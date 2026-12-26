BEGIN;
CREATE OR REPLACE VIEW delivery_invoice_origin_candidates AS
SELECT b."organizationId",b.id AS "billingOutcomeId",b."salesOrderId",b."invoiceNumber",b."customerReceivableDocumentId" AS "receivableDocumentId",
  b."customerLedgerEntryId",b."ledgerPostingBatchId" AS "postingBatchId",b."journalEntryId",b."fiscalDocumentId",
  CASE
    WHEN o.id IS NULL OR o.channel<>'DELIVERY' THEN 'Sales order or tenant is inconsistent.'
    WHEN NOT EXISTS (SELECT FROM users u WHERE u.id=b."postedById" AND u."organizationId"=b."organizationId") THEN 'The billing actor did not belong to this organization.'
    WHEN ev.id IS NULL OR ev."sourceId" IS DISTINCT FROM o.id OR ev."sourceType" IS DISTINCT FROM 'DELIVERY_ORDER' OR ev."eventType"<>'delivery.order.billed'
      OR ev."actorId" IS DISTINCT FROM b."postedById" OR ev.status IN ('FAILED','REJECTED') THEN 'The original trade billing command is missing or inconsistent.'
    WHEN r.id IS NULL OR r.version<>1 OR r."supersedesDocumentId" IS NOT NULL OR r."sourceSalesOrderId" IS DISTINCT FROM o.id OR r."customerId"<>o."customerId"
      OR r."totalAmount"<>b."totalAmount" OR r.currency<>b.currency OR r."openingRevisionId" IS NOT NULL THEN 'The original order receivable is missing or inconsistent.'
    WHEN (r."deliveryBillingOutcomeId" IS DISTINCT FROM b.id AND (b."invoiceSourceKey" IS NOT NULL OR r."deliveryBillingOutcomeId" IS NOT NULL OR
      r.metadata->>'source' IS DISTINCT FROM 'DELIVERY_BILLING_OUTCOME' OR r.metadata->>'billingOutcomeId' IS DISTINCT FROM b.id))
      OR EXISTS(SELECT FROM customer_receivable_documents s WHERE s."organizationId"=b."organizationId" AND s.id<>r.id AND s.version=1
        AND (s."deliveryBillingOutcomeId"=b.id OR s.metadata->>'billingOutcomeId'=b.id))
      OR EXISTS(SELECT FROM delivery_billing_outcomes s WHERE s."organizationId"=b."organizationId" AND s.id<>b.id AND s."customerReceivableDocumentId"=r.id)
      THEN 'The receivable origin is missing or ambiguous.'
    WHEN l.id IS NULL OR l."customerId"<>o."customerId" OR l.type<>'SALE' OR l."referenceType" IS DISTINCT FROM 'CUSTOMER_RECEIVABLE_DOCUMENT'
      OR l."referenceId" IS DISTINCT FROM r.id OR l.debit<>b."totalAmount" OR l.credit<>0 THEN 'The original customer ledger debit is missing or inconsistent.'
    WHEN pb.id IS NULL OR pb."sourceId"<>b.id OR pb."sourceType"<>'DELIVERY_INVOICE' OR pb."postingPurpose"<>'SALES_INVOICE' OR pb.status NOT IN ('POSTED','REVERSED')
      OR j.id IS NULL OR j."sourceType" IS DISTINCT FROM 'DELIVERY_INVOICE' OR j."sourceId" IS DISTINCT FROM b.id OR j."postingBatchId" IS DISTINCT FROM pb.id
      OR j."postingPurpose" IS DISTINCT FROM 'SALES_INVOICE' OR j.currency<>b.currency OR j.status NOT IN ('POSTED','REVERSED') OR j."reversalOfEntryId" IS NOT NULL
      OR NOT EXISTS (SELECT FROM journal_entry_lines jl WHERE jl."journalEntryId"=j.id GROUP BY jl."journalEntryId" HAVING sum(jl.debit)=b."totalAmount" AND sum(jl.credit)=b."totalAmount" AND bool_and(jl.currency=b.currency))
      OR NOT EXISTS(SELECT FROM accounting_source_links a WHERE a."organizationId"=b."organizationId" AND a."sourceType"='DELIVERY_INVOICE' AND a."sourceId"=b.id AND a."postingBatchId"=pb.id AND a."journalEntryId"=j.id)
      THEN 'The posted original invoice journal or source link is missing or inconsistent.'
    WHEN (SELECT count(*) FROM fiscal_documents x WHERE x."organizationId"=b."organizationId" AND x."sourceType"='DELIVERY_INVOICE' AND x."sourceId"=b.id AND x."documentType"='SALES_INVOICE' AND x."originalFiscalDocumentId" IS NULL)
      <> CASE WHEN b."fiscalDocumentId" IS NULL THEN 0 ELSE 1 END OR (b."fiscalDocumentId" IS NOT NULL AND
      (fd.id IS NULL OR fd."sourceId"<>b.id OR fd."sourceType"<>'DELIVERY_INVOICE' OR fd."documentType"<>'SALES_INVOICE' OR fd."originalFiscalDocumentId" IS NOT NULL
        OR fd."postingBatchId"<>pb.id OR fd."journalEntryId" IS DISTINCT FROM j.id OR fd.currency<>b.currency OR fd."totalAmount"<>b."totalAmount")) THEN 'The original fiscal invoice mapping is ambiguous or inconsistent.'
  END AS "reviewReason"
FROM delivery_billing_outcomes b
LEFT JOIN sales_orders o ON o.id=b."salesOrderId" AND o."organizationId"=b."organizationId"
LEFT JOIN business_events ev ON ev.id=b."commandEventId" AND ev."organizationId"=b."organizationId"
LEFT JOIN customer_receivable_documents r ON r.id=b."customerReceivableDocumentId" AND r."organizationId"=b."organizationId"
LEFT JOIN customer_ledger_entries l ON l.id=b."customerLedgerEntryId" AND l."organizationId"=b."organizationId"
LEFT JOIN ledger_posting_batches pb ON pb.id=b."ledgerPostingBatchId" AND pb."organizationId"=b."organizationId"
LEFT JOIN journal_entries j ON j.id=b."journalEntryId" AND j."organizationId"=b."organizationId"
LEFT JOIN fiscal_documents fd ON fd.id=b."fiscalDocumentId" AND fd."organizationId"=b."organizationId";

-- Older workers do not call the receipt writer. Their full financial posting is visible here at commit.
-- The trigger applies only to new bills; historical ambiguous records stay available for scoped review.
CREATE FUNCTION protect_legacy_receivable_billing_reference() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN
  IF NEW.version=1 AND NEW.metadata->>'source'='DELIVERY_BILLING_OUTCOME' AND NEW."deliveryBillingOutcomeId" IS NULL AND NOT EXISTS (
    SELECT FROM delivery_billing_outcomes b JOIN sales_orders o ON o.id=b."salesOrderId" AND o."organizationId"=b."organizationId"
    WHERE b.id=NEW.metadata->>'billingOutcomeId' AND b."organizationId"=NEW."organizationId" AND b."salesOrderId"=NEW."sourceSalesOrderId" AND o."customerId"=NEW."customerId"
      AND b."invoiceSourceKey" IS NULL AND b.currency=NEW.currency AND b."totalAmount"=NEW."totalAmount" AND b."commandEventId"=NEW.metadata->>'sourceEventId') THEN
    RAISE EXCEPTION 'An older receivable cannot claim a different trade billing origin' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER legacy_receivable_billing_reference BEFORE INSERT ON customer_receivable_documents FOR EACH ROW EXECUTE FUNCTION protect_legacy_receivable_billing_reference();

CREATE FUNCTION finish_trade_invoice_origin() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM business_events e WHERE e.id=NEW."commandEventId" AND e."organizationId"=NEW."organizationId" AND e."eventType"='delivery.order.billed' AND e.status='APPLIED') THEN
    RAISE EXCEPTION 'Cannot commit a trade invoice without its applied billing command' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT FROM delivery_invoice_origins WHERE "billingOutcomeId"=NEW.id AND "organizationId"=NEW."organizationId") THEN
    IF NOT EXISTS (SELECT FROM delivery_invoice_origin_candidates WHERE "billingOutcomeId"=NEW.id AND "organizationId"=NEW."organizationId" AND "reviewReason" IS NULL) THEN
      RAISE EXCEPTION 'Original trade billing evidence changed before commit' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  END IF;
  INSERT INTO delivery_invoice_origins ("organizationId","billingOutcomeId","salesOrderId","receivableDocumentId","customerLedgerEntryId","postingBatchId","journalEntryId","fiscalDocumentId")
    SELECT "organizationId","billingOutcomeId","salesOrderId","receivableDocumentId","customerLedgerEntryId","postingBatchId","journalEntryId","fiscalDocumentId"
    FROM delivery_invoice_origin_candidates WHERE "billingOutcomeId"=NEW.id AND "organizationId"=NEW."organizationId" AND "reviewReason" IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cannot commit a trade invoice without a provable original receivable and journal. Finance review is required.' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_trade_invoice_origin AFTER INSERT ON delivery_billing_outcomes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finish_trade_invoice_origin();
COMMIT;
