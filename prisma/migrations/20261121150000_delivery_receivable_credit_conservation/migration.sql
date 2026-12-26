BEGIN;
-- One verified source for the application service, the state transition and the commit-time completeness check.
CREATE VIEW delivery_receivable_credit_evidence_v1 AS
SELECT c.id,c."organizationId",c."receivableDocumentId",c.amount,c.currency,c."approvedById",
       c."effectiveAt" AT TIME ZONE 'UTC' AS "effectiveAt",c."businessEventId",c."evidenceHash"
FROM delivery_customer_return_credits c
JOIN delivery_customer_returns r ON r.id=c."returnId" AND r."organizationId"=c."organizationId" AND r."receivableDocumentId"=c."receivableDocumentId"
JOIN delivery_invoice_origins origin ON origin."organizationId"=c."organizationId" AND origin."receivableDocumentId"=c."receivableDocumentId"
  AND origin."salesOrderId"=r."salesOrderId" AND origin."billingOutcomeId"=r."billingOutcomeId"
JOIN customer_receivable_documents d ON d.id=c."receivableDocumentId" AND d."organizationId"=c."organizationId" AND d.currency=c.currency
JOIN customer_ledger_entries l ON l.id=c."customerLedgerEntryId" AND l."organizationId"=d."organizationId" AND l."customerId"=d."customerId"
  AND l.type='CREDIT_NOTE' AND l."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT' AND l."referenceId"=d.id AND l.debit=0 AND l.credit=c.amount
JOIN ledger_posting_batches b ON b.id=c."ledgerPostingBatchId" AND b."organizationId"=d."organizationId"
  AND b."sourceType"='DELIVERY_INVOICE' AND b."sourceId"=c.id AND b."postingPurpose"='ADJUSTMENT' AND b.status='POSTED'
JOIN journal_entries j ON j.id=c."journalEntryId" AND j."organizationId"=b."organizationId" AND j."postingBatchId"=b.id AND j."periodId"=b."periodId"
  AND j."sourceType"=b."sourceType" AND j."sourceId"=b."sourceId" AND j."postingPurpose"=b."postingPurpose" AND j.currency=c.currency AND j.status='POSTED'
JOIN business_events e ON e.id=c."businessEventId" AND e."organizationId"=d."organizationId" AND e."actorId"=c."approvedById"
  AND e."eventType"='delivery.return.credit_posted' AND e."sourceType"='DELIVERY_INVOICE' AND e."sourceId"=c.id
WHERE c.amount>0 AND c.amount=c."merchandiseNet"+c."merchandiseTax" AND c.freight=0 AND c."freightTax"=0
  AND c."evidenceHash"~'^[0-9a-f]{64}$'
  AND c.amount=(SELECT sum(line.credit-line.debit) FROM journal_entry_lines line JOIN chart_of_accounts a ON a.id=line."accountId"
    AND a."organizationId"=c."organizationId" AND a."mappingKey"='ACCOUNTS_RECEIVABLE' WHERE line."journalEntryId"=j.id);

CREATE FUNCTION receivable_state_delivery_credit(meta jsonb) RETURNS numeric IMMUTABLE LANGUAGE plpgsql AS $$
DECLARE amount text; BEGIN
 IF meta IS NULL OR NOT (meta ? 'deliveryCreditV1') THEN RETURN 0; END IF;
 amount := meta #>> '{deliveryCreditV1,creditedAmount}';
 IF jsonb_typeof(meta#>'{deliveryCreditV1,creditedAmount}') IS DISTINCT FROM 'string' OR amount !~ '^(0|[1-9][0-9]{0,11})\.[0-9]{2}$' THEN
  RAISE EXCEPTION 'Invalid monetary delivery credit metadata' USING ERRCODE='23514'; END IF;
 RETURN amount::numeric;
END $$;

CREATE UNIQUE INDEX receivable_delivery_credit_once ON customer_receivable_document_states("organizationId","sourceId") WHERE "sourceType"='DELIVERY_CUSTOMER_RETURN_CREDIT';
CREATE FUNCTION guard_receivable_delivery_credit_state() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous customer_receivable_document_states%ROWTYPE; doc customer_receivable_documents%ROWTYPE;
  old_credit numeric; next_credit numeric; native_amount numeric;
BEGIN
 SELECT * INTO doc FROM customer_receivable_documents WHERE id=NEW."documentId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Receivable invoice is unavailable' USING ERRCODE='23514'; END IF;
 SELECT * INTO previous FROM customer_receivable_document_states WHERE "documentId"=doc.id AND "organizationId"=doc."organizationId" ORDER BY version DESC LIMIT 1;
 old_credit:=receivable_state_delivery_credit(previous.metadata);next_credit:=receivable_state_delivery_credit(NEW.metadata);
 IF old_credit=0 AND next_credit=0 AND NEW."sourceType"<>'DELIVERY_CUSTOMER_RETURN_CREDIT' THEN RETURN NEW; END IF;
 IF previous.id IS NULL OR NEW.version<>previous.version+1 OR NEW."previousStateHash" IS DISTINCT FROM previous."stateHash"
   OR previous.status IN('CANCELLED','VOIDED') OR NEW.status IN('CANCELLED','VOIDED')
   OR NEW."paidAmount"<0 OR NEW."unpaidAmount"<0 OR NEW."paidAmount"+next_credit+NEW."unpaidAmount"<>doc."totalAmount" OR
   NEW.status::text<>(CASE WHEN NEW."unpaidAmount"=0 THEN 'PAID' WHEN NEW."paidAmount">0 THEN 'PARTIALLY_PAID' ELSE 'ISSUED' END) THEN
   RAISE EXCEPTION 'Cash, credited and open amounts must conserve the original invoice with continuous history' USING ERRCODE='23514'; END IF;
 IF NEW."sourceType"='DELIVERY_CUSTOMER_RETURN_CREDIT' THEN
  SELECT amount INTO native_amount FROM delivery_receivable_credit_evidence_v1 c WHERE c.id=NEW."sourceId" AND c."organizationId"=doc."organizationId"
   AND c."receivableDocumentId"=doc.id AND c."approvedById"=NEW."actorId" AND c."effectiveAt"=NEW."effectiveAt" AND c."evidenceHash"=NEW."evidenceHash"
   AND c."businessEventId"=(NEW.metadata->>'deliveryCreditPostingEventId');
  IF native_amount IS NULL OR old_credit+native_amount<>next_credit OR previous."paidAmount"<>NEW."paidAmount"
     OR previous."unpaidAmount"-native_amount<>NEW."unpaidAmount" THEN
     RAISE EXCEPTION 'Delivery credit state requires its exact independently posted invoice credit' USING ERRCODE='23514'; END IF;
 ELSIF next_credit<>old_credit THEN RAISE EXCEPTION 'A cash writer must preserve cumulative noncash invoice credit' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER receivable_delivery_credit_conservation BEFORE INSERT ON customer_receivable_document_states FOR EACH ROW EXECUTE FUNCTION guard_receivable_delivery_credit_state();

CREATE FUNCTION require_delivery_credit_receivable_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM customer_receivable_document_states s JOIN business_events e ON e.id=NEW."businessEventId" AND e."organizationId"=NEW."organizationId"
    WHERE s."organizationId"=NEW."organizationId" AND s."documentId"=NEW."receivableDocumentId" AND s."sourceId"=NEW.id
    AND s."sourceType"='DELIVERY_CUSTOMER_RETURN_CREDIT' AND s."evidenceHash"=NEW."evidenceHash" AND e.status='APPLIED') THEN
   RAISE EXCEPTION 'Posted credit requires one matching receivable state and applied event in the same transaction' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER delivery_credit_receivable_applied AFTER INSERT ON delivery_customer_return_credits
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_delivery_credit_receivable_state();

-- A partially upgraded workspace must reconcile any prior noncash state to a real posted credit before enabling this writer.
DO $$ BEGIN
 IF EXISTS(SELECT FROM delivery_customer_return_credits c LEFT JOIN customer_receivable_document_states s ON s."organizationId"=c."organizationId"
    AND s."documentId"=c."receivableDocumentId" AND s."sourceType"='DELIVERY_CUSTOMER_RETURN_CREDIT' AND s."sourceId"=c.id
    WHERE s.id IS NULL OR s."evidenceHash" IS DISTINCT FROM c."evidenceHash")
 OR EXISTS(SELECT FROM customer_receivable_document_states s JOIN customer_receivable_documents d ON d.id=s."documentId" AND d."organizationId"=s."organizationId"
   WHERE s.metadata ? 'deliveryCreditV1' AND
    (s."paidAmount"+receivable_state_delivery_credit(s.metadata)+s."unpaidAmount"<>d."totalAmount"
     OR NOT EXISTS(SELECT FROM delivery_customer_return_credits c WHERE c."receivableDocumentId"=s."documentId"))) THEN
   RAISE EXCEPTION 'Reconcile existing invoice credits and versioned balances before activating the credit reducer' USING ERRCODE='23514';
 END IF;
END $$;
COMMIT;
