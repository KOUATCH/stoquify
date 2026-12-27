BEGIN;
-- The statutory service can issue after the sales invoice. Its existing unique original-source key is its durable link.
-- The billing and AR documents keep their original bytes, including any initial absence of a fiscal ID.
CREATE OR REPLACE VIEW delivery_invoice_origin_candidates AS
SELECT b."organizationId",b.id AS "billingOutcomeId",b."salesOrderId",b."invoiceNumber",b."customerReceivableDocumentId" AS "receivableDocumentId",
  b."customerLedgerEntryId",b."ledgerPostingBatchId" AS "postingBatchId",b."journalEntryId",fd.id AS "fiscalDocumentId",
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
    WHEN (b."fiscalDocumentId" IS NOT NULL AND b."fiscalDocumentId" IS DISTINCT FROM fd.id) OR (fd.id IS NOT NULL AND
      (fd."originalFiscalDocumentId" IS NOT NULL OR fd."postingBatchId"<>pb.id OR fd."journalEntryId" IS DISTINCT FROM j.id OR fd.currency<>b.currency OR fd."totalAmount"<>b."totalAmount"
       OR NOT EXISTS(SELECT FROM accounting_source_links a WHERE a.id=fd."accountingSourceLinkId" AND a."organizationId"=b."organizationId" AND a."sourceType"='DELIVERY_INVOICE'
          AND a."sourceId"=b.id AND a."postingBatchId"=pb.id AND a."journalEntryId"=j.id))) THEN 'The original fiscal invoice mapping is inconsistent.'
  END AS "reviewReason"
FROM delivery_billing_outcomes b
LEFT JOIN sales_orders o ON o.id=b."salesOrderId" AND o."organizationId"=b."organizationId"
LEFT JOIN business_events ev ON ev.id=b."commandEventId" AND ev."organizationId"=b."organizationId"
LEFT JOIN customer_receivable_documents r ON r.id=b."customerReceivableDocumentId" AND r."organizationId"=b."organizationId"
LEFT JOIN customer_ledger_entries l ON l.id=b."customerLedgerEntryId" AND l."organizationId"=b."organizationId"
LEFT JOIN ledger_posting_batches pb ON pb.id=b."ledgerPostingBatchId" AND pb."organizationId"=b."organizationId"
LEFT JOIN journal_entries j ON j.id=b."journalEntryId" AND j."organizationId"=b."organizationId"
LEFT JOIN fiscal_documents fd ON fd."organizationId"=b."organizationId" AND fd."sourceType"='DELIVERY_INVOICE' AND fd."sourceId"=b.id AND fd."documentType"='SALES_INVOICE';

CREATE FUNCTION protect_trade_fiscal_lineage() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW."sourceType"='DELIVERY_INVOICE' AND NEW."documentType"='SALES_INVOICE' AND
    (OLD."sourceType" IS DISTINCT FROM NEW."sourceType" OR OLD."documentType" IS DISTINCT FROM NEW."documentType") THEN
    RAISE EXCEPTION 'An existing fiscal document cannot be relabeled as a trade invoice' USING ERRCODE='23514';
  END IF;
  IF TG_OP<>'INSERT' AND OLD."sourceType"='DELIVERY_INVOICE' AND OLD."documentType"='SALES_INVOICE' THEN
    IF TG_OP='DELETE' OR (OLD.id,OLD."organizationId",OLD."sourceType",OLD."sourceId",OLD."documentType",OLD."originalFiscalDocumentId",OLD."postingBatchId",OLD."journalEntryId",OLD."accountingSourceLinkId",OLD.currency,OLD."totalAmount",OLD."subtotal",OLD."taxAmount",OLD."discountAmount",OLD."sourceNumber",OLD."sourceDate",OLD."issueDate",OLD."canonicalPayload",OLD."canonicalPayloadHash") IS DISTINCT FROM
      (NEW.id,NEW."organizationId",NEW."sourceType",NEW."sourceId",NEW."documentType",NEW."originalFiscalDocumentId",NEW."postingBatchId",NEW."journalEntryId",NEW."accountingSourceLinkId",NEW.currency,NEW."totalAmount",NEW."subtotal",NEW."taxAmount",NEW."discountAmount",NEW."sourceNumber",NEW."sourceDate",NEW."issueDate",NEW."canonicalPayload",NEW."canonicalPayloadHash")
      THEN RAISE EXCEPTION 'Original trade fiscal identity and posting evidence are immutable' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF NEW."sourceType"='DELIVERY_INVOICE' AND NEW."documentType"='SALES_INVOICE' AND NOT EXISTS(
    SELECT FROM delivery_billing_outcomes b JOIN ledger_posting_batches pb ON pb.id=NEW."postingBatchId" AND pb."organizationId"=b."organizationId" AND pb."sourceType"='DELIVERY_INVOICE' AND pb."sourceId"=b.id AND pb."postingPurpose"='SALES_INVOICE' AND pb.status='POSTED'
    JOIN journal_entries j ON j.id=NEW."journalEntryId" AND j."organizationId"=b."organizationId" AND j."postingBatchId"=pb.id AND j."sourceId"=b.id AND j."sourceType"='DELIVERY_INVOICE' AND j."postingPurpose"='SALES_INVOICE' AND j.status='POSTED' AND j."reversalOfEntryId" IS NULL
    JOIN accounting_source_links a ON a.id=NEW."accountingSourceLinkId" AND a."organizationId"=b."organizationId" AND a."sourceType"='DELIVERY_INVOICE' AND a."sourceId"=b.id AND a."journalEntryId"=j.id AND a."postingBatchId"=pb.id
    WHERE b.id=NEW."sourceId" AND b."organizationId"=NEW."organizationId" AND NEW."originalFiscalDocumentId" IS NULL AND b.currency=NEW.currency AND b."totalAmount"=NEW."totalAmount"
  ) THEN RAISE EXCEPTION 'Fiscal invoice must refer to this trade invoice and its original posted journal' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER original_trade_fiscal_lineage BEFORE INSERT OR UPDATE OR DELETE ON fiscal_documents FOR EACH ROW EXECUTE FUNCTION protect_trade_fiscal_lineage();
COMMIT;
