BEGIN;

-- Stage 1 keeps both original single-invoice constraints. Existing documents and hashes are never updated.
ALTER TABLE delivery_billing_outcomes ADD COLUMN "invoiceSourceKey" VARCHAR(191),
  ADD CONSTRAINT trade_invoice_source_key_nonblank CHECK ("invoiceSourceKey" IS NULL OR ("invoiceSourceKey"=trim("invoiceSourceKey") AND length("invoiceSourceKey")>0));
CREATE UNIQUE INDEX delivery_bills_org_order_id_key ON delivery_billing_outcomes("organizationId","salesOrderId",id);
CREATE UNIQUE INDEX delivery_bills_source_key ON delivery_billing_outcomes("organizationId","invoiceSourceKey");
CREATE INDEX delivery_bills_org_order_idx ON delivery_billing_outcomes("organizationId","salesOrderId");
ALTER TABLE customer_receivable_documents ADD COLUMN "deliveryBillingOutcomeId" TEXT,
  ADD CONSTRAINT receivable_trade_order_required CHECK ("deliveryBillingOutcomeId" IS NULL OR ("sourceSalesOrderId" IS NOT NULL AND "openingRevisionId" IS NULL AND "openingSourceId" IS NULL)),
  ADD CONSTRAINT receivable_trade_billing_fk FOREIGN KEY ("organizationId","sourceSalesOrderId","deliveryBillingOutcomeId")
  REFERENCES delivery_billing_outcomes("organizationId","salesOrderId",id) ON UPDATE RESTRICT ON DELETE RESTRICT;
CREATE UNIQUE INDEX receivable_billing_version_key ON customer_receivable_documents("organizationId","deliveryBillingOutcomeId",version);
CREATE INDEX receivable_order_versions_idx ON customer_receivable_documents("organizationId","sourceSalesOrderId",version);

CREATE TABLE delivery_invoice_order_modes (
  "salesOrderId" TEXT PRIMARY KEY CONSTRAINT delivery_invoice_mode_order_fk REFERENCES sales_orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "organizationId" TEXT NOT NULL, "wholeOrder" BOOLEAN NOT NULL
);
INSERT INTO delivery_invoice_order_modes SELECT DISTINCT "salesOrderId","organizationId",true FROM delivery_billing_outcomes;

-- Concurrent whole-order and invoice-specific writers must compete on a physical unique row even at Repeatable Read.
CREATE FUNCTION protect_trade_billing_mode() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE order_org TEXT; whole BOOLEAN;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.id,NEW."organizationId",NEW."salesOrderId",NEW."invoiceSourceKey") IS DISTINCT FROM
       (OLD.id,OLD."organizationId",OLD."salesOrderId",OLD."invoiceSourceKey") THEN
      RAISE EXCEPTION 'Trade invoice source identity is immutable' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT "organizationId" INTO order_org FROM sales_orders WHERE id=NEW."salesOrderId" FOR KEY SHARE;
  IF order_org IS DISTINCT FROM NEW."organizationId" THEN RAISE EXCEPTION 'Trade invoice requires a tenant-owned order' USING ERRCODE='23514'; END IF;
  whole := NEW."invoiceSourceKey" IS NULL;
  INSERT INTO delivery_invoice_order_modes ("salesOrderId","organizationId","wholeOrder") VALUES (NEW."salesOrderId",NEW."organizationId",whole)
    ON CONFLICT ("salesOrderId") DO UPDATE SET "wholeOrder"=EXCLUDED."wholeOrder"
      WHERE delivery_invoice_order_modes."wholeOrder"=EXCLUDED."wholeOrder" AND delivery_invoice_order_modes."organizationId"=EXCLUDED."organizationId";
  IF NOT FOUND THEN RAISE EXCEPTION 'A whole-order invoice and invoice-specific billings cannot be combined for one order' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_billing_mode_guard BEFORE INSERT OR UPDATE ON delivery_billing_outcomes FOR EACH ROW EXECUTE FUNCTION protect_trade_billing_mode();
CREATE FUNCTION retain_trade_billing_mode() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN
  IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Retained trade invoice order mode is immutable' USING ERRCODE='23514'; END $$;
CREATE TRIGGER trade_mode_immutable BEFORE UPDATE OR DELETE ON delivery_invoice_order_modes FOR EACH ROW EXECUTE FUNCTION retain_trade_billing_mode();

CREATE TABLE delivery_invoice_origins (
  "billingOutcomeId" TEXT PRIMARY KEY CONSTRAINT delivery_invoice_origin_bill_fk REFERENCES delivery_billing_outcomes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "organizationId" TEXT NOT NULL,
  "salesOrderId" TEXT NOT NULL CONSTRAINT delivery_invoice_origin_order_fk REFERENCES sales_orders(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "receivableDocumentId" TEXT NOT NULL CONSTRAINT delivery_invoice_origin_ar_key UNIQUE CONSTRAINT delivery_invoice_origin_ar_fk REFERENCES customer_receivable_documents(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "customerLedgerEntryId" TEXT NOT NULL CONSTRAINT delivery_invoice_origin_customer_ledger_key UNIQUE CONSTRAINT delivery_invoice_origin_customer_ledger_fk REFERENCES customer_ledger_entries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "postingBatchId" TEXT NOT NULL CONSTRAINT delivery_invoice_origin_batch_key UNIQUE CONSTRAINT delivery_invoice_origin_batch_fk REFERENCES ledger_posting_batches(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "journalEntryId" TEXT NOT NULL CONSTRAINT delivery_invoice_origin_journal_key UNIQUE CONSTRAINT delivery_invoice_origin_journal_fk REFERENCES journal_entries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "fiscalDocumentId" TEXT CONSTRAINT delivery_invoice_origin_fiscal_key UNIQUE CONSTRAINT delivery_invoice_origin_fiscal_fk REFERENCES fiscal_documents(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);
CREATE INDEX delivery_invoice_origin_order_idx ON delivery_invoice_origins("organizationId","salesOrderId");

CREATE VIEW delivery_invoice_origin_candidates AS
SELECT b."organizationId",b.id AS "billingOutcomeId",b."salesOrderId",b."invoiceNumber",b."customerReceivableDocumentId" AS "receivableDocumentId",
  b."customerLedgerEntryId",b."ledgerPostingBatchId" AS "postingBatchId",b."journalEntryId",b."fiscalDocumentId",
  CASE
    WHEN o.id IS NULL OR o.channel<>'DELIVERY' THEN 'Sales order or tenant is inconsistent.'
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

CREATE FUNCTION validate_delivery_invoice_origin() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'The original trade invoice receipt is immutable' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (SELECT FROM delivery_invoice_origin_candidates c WHERE c."organizationId"=NEW."organizationId" AND c."billingOutcomeId"=NEW."billingOutcomeId" AND c."reviewReason" IS NULL
    AND (c."salesOrderId",c."receivableDocumentId",c."customerLedgerEntryId",c."postingBatchId",c."journalEntryId",c."fiscalDocumentId") IS NOT DISTINCT FROM
        (NEW."salesOrderId",NEW."receivableDocumentId",NEW."customerLedgerEntryId",NEW."postingBatchId",NEW."journalEntryId",NEW."fiscalDocumentId"))
    THEN RAISE EXCEPTION 'Trade invoice original evidence requires Finance review' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_invoice_origin_guard BEFORE INSERT OR UPDATE OR DELETE ON delivery_invoice_origins FOR EACH ROW EXECUTE FUNCTION validate_delivery_invoice_origin();

-- Historical receipts are linked by explicitly scoped backfill only after the preflight result has been reviewed.
CREATE FUNCTION protect_retained_delivery_bill() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM delivery_invoice_origins WHERE "billingOutcomeId"=OLD.id) AND (TG_OP='DELETE' OR
    (to_jsonb(OLD)-'status') IS DISTINCT FROM (to_jsonb(NEW)-'status')) THEN
    RAISE EXCEPTION 'The original linked trade billing evidence is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
CREATE TRIGGER retained_delivery_bill_guard BEFORE UPDATE OR DELETE ON delivery_billing_outcomes FOR EACH ROW EXECUTE FUNCTION protect_retained_delivery_bill();

-- A legacy delivery receivable or correction may only join its existing source mode. POS/opening receipts keep their historical rules.
INSERT INTO delivery_invoice_order_modes SELECT DISTINCT o.id,o."organizationId",true FROM sales_orders o JOIN customer_receivable_documents r
  ON r."sourceSalesOrderId"=o.id AND r."organizationId"=o."organizationId" WHERE o.channel='DELIVERY' ON CONFLICT DO NOTHING;
CREATE FUNCTION protect_trade_receivable_identity() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE whole BOOLEAN := true; previous_bill TEXT; order_channel TEXT; order_customer TEXT;
BEGIN
  IF NEW."sourceSalesOrderId" IS NULL THEN RETURN NEW; END IF;
  SELECT channel::text,"customerId" INTO order_channel,order_customer FROM sales_orders WHERE id=NEW."sourceSalesOrderId" AND "organizationId"=NEW."organizationId";
  IF NEW."deliveryBillingOutcomeId" IS NULL AND order_channel IS DISTINCT FROM 'DELIVERY' THEN RETURN NEW; END IF;
  IF order_channel IS DISTINCT FROM 'DELIVERY' OR order_customer IS DISTINCT FROM NEW."customerId" THEN RAISE EXCEPTION 'Receivable and delivery source must belong to the same order and customer' USING ERRCODE='23514'; END IF;
  IF NEW."deliveryBillingOutcomeId" IS NOT NULL THEN
    SELECT b."invoiceSourceKey" IS NULL INTO whole FROM delivery_billing_outcomes b WHERE b.id=NEW."deliveryBillingOutcomeId" AND b."organizationId"=NEW."organizationId" AND b."salesOrderId"=NEW."sourceSalesOrderId"
      AND (NEW.version<>1 OR (b.currency=NEW.currency AND b."totalAmount"=NEW."totalAmount" AND b."invoiceNumber"=NEW."documentNumber"));
    IF NOT FOUND THEN RAISE EXCEPTION 'Receivable does not match its specific billing outcome' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW."supersedesDocumentId" IS NOT NULL THEN
    SELECT "deliveryBillingOutcomeId" INTO previous_bill FROM customer_receivable_documents WHERE id=NEW."supersedesDocumentId" AND "organizationId"=NEW."organizationId";
    IF previous_bill IS DISTINCT FROM NEW."deliveryBillingOutcomeId" THEN RAISE EXCEPTION 'A revision must preserve its invoice identity' USING ERRCODE='23514'; END IF;
  END IF;
  INSERT INTO delivery_invoice_order_modes ("salesOrderId","organizationId","wholeOrder") VALUES (NEW."sourceSalesOrderId",NEW."organizationId",whole)
    ON CONFLICT ("salesOrderId") DO UPDATE SET "wholeOrder"=EXCLUDED."wholeOrder" WHERE delivery_invoice_order_modes."organizationId"=EXCLUDED."organizationId" AND delivery_invoice_order_modes."wholeOrder"=EXCLUDED."wholeOrder";
  IF NOT FOUND THEN RAISE EXCEPTION 'Order-only receivables and invoice-specific sources cannot be combined' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_receivable_source_guard BEFORE INSERT ON customer_receivable_documents FOR EACH ROW EXECUTE FUNCTION protect_trade_receivable_identity();
COMMIT;
