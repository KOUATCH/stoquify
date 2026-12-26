-- Run with psql -X -qAt -v ON_ERROR_STOP=1 on an isolated copy of only the four manufacturing cases.
-- Aggregate the two successful journeys. The denial drills have no retained commission.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
DO $pilot$
BEGIN
  IF current_database() !~ '^stoquify_commercial_agent_test_[0-9a-f]{8,}$'
     OR current_schema() IS DISTINCT FROM 'public' OR current_user <> 'stoquify_test'
     OR host(inet_server_addr()) IS DISTINCT FROM '127.0.0.1'
     OR inet_server_port() IS DISTINCT FROM 55485
     OR (SELECT count(*) FROM organizations) <> 4
     OR EXISTS (SELECT 1 FROM organizations WHERE slug NOT LIKE 'commercial-finance-%'
       OR name IS DISTINCT FROM 'Synthetic commercial finance')
     OR (SELECT count(*) FROM commercial_agent_settlements) <> 4
     OR (SELECT count(*) FROM commercial_agent_commission_statements) <> 3 THEN
    RAISE EXCEPTION 'Expected an isolated commercial agent manufacturing exercise';
  END IF;
END $pilot$;
SELECT jsonb_build_object(
 'settlement', s.reference, 'businessDay', s."businessDate", 'status',s.status, 'currency',s.currency,
 'dispatches', lots.dispatches, 'batch',lots.batch,'issued',lots.issued,'sold',lots.sold,'returned',lots.returned,
 'quarantined',lots.held,'remaining',lots.remaining,'missing',lots.missing,'approvedGross',s."salesTotal",'declared',s."declaredCash",
 'counted',s."countedCash",'tax',sp."taxAmount",'net',sp."netAmount",'costOfSales',sp."costAmount",
 'saleableValue',(SELECT sum("totalValue") FROM inventory_levels WHERE "locationId"=s."locationId"),
 'heldValue',(SELECT sum("totalValue") FROM inventory_levels WHERE "locationId"=a."quarantineLocationId"),
 'issuedCost',(SELECT sum("totalCost") FROM inventory_transactions WHERE "organizationId"=s."organizationId" AND "locationId"=a."custodyLocationId" AND type='TRANSFER_IN'),
 'collections',(SELECT jsonb_agg(jsonb_build_object('verifiedUtc',to_char(d."verifiedAt",'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
 'postedDay',j."entryDate"::date,'amount',d.amount,'period',ap."periodNumber") ORDER BY d."verifiedAt")
 FROM commercial_agent_deposit_allocations d JOIN journal_entries j ON j.id=d."journalEntryId" JOIN accounting_periods ap ON ap.id=j."periodId" WHERE d."salePostingId"=sp.id),
 'commission',(SELECT jsonb_agg(jsonb_build_object('month',to_char(c.month,'YYYY-MM'),'net',c."netSales",'rate',c."ratePercent",'earned',c."commissionAmount",
 'accrued',(SELECT sum(amount) FROM commercial_agent_finance_controls WHERE "statementId"=c.id AND operation='ACCRUE' AND status='APPROVED'),
 'paid',(SELECT sum(amount) FROM commercial_agent_finance_controls WHERE "statementId"=c.id AND operation='PAY' AND status='APPROVED')) ORDER BY c.month)
 FROM commercial_agent_commission_statements c WHERE c."agentId"=a.id),
 'journalCount', audit.entries, 'journalDebits',audit.debits, 'journalCredits', audit.credits,'ledgerBalanced',audit.balanced,
 'accountingHolds',(SELECT jsonb_agg(metadata->>'blockerCode') FROM ledger_posting_batches WHERE "organizationId"=s."organizationId" AND status='FAILED'))
FROM commercial_agent_settlements s JOIN commercial_agents a ON a.id=s."agentId"
JOIN commercial_agent_sale_postings sp ON sp."settlementId"=s.id
JOIN LATERAL (SELECT count(distinct d."dispatchId") AS dispatches,min(d."batchNumber") AS batch,sum(d.quantity) AS issued,sum(d."remainingQuantity") AS remaining,
 sum(l."soldQuantity") AS sold,sum(l."saleableQuantity") AS returned,sum(l."damagedQuantity") AS held,sum(l."missingQuantity") AS missing
 FROM commercial_agent_settlement_lines l JOIN commercial_agent_dispatch_lines d ON d.id=l."dispatchLineId" WHERE l."settlementId"=s.id) lots ON true
JOIN LATERAL (SELECT count(*) AS entries,sum(debits) AS debits,sum(credits) AS credits,bool_and(debits=credits AND status='POSTED') AS balanced FROM
 (SELECT j.id,j.status,sum(l.debit) AS debits,sum(l.credit) AS credits FROM journal_entries j LEFT JOIN journal_entry_lines l ON l."journalEntryId"=j.id
 WHERE j."organizationId"=s."organizationId" GROUP BY j.id,j.status) q) audit ON true
WHERE EXISTS (SELECT 1 FROM commercial_agent_commission_statements c WHERE c."agentId"=a.id)
ORDER BY s.reference;
COMMIT;
