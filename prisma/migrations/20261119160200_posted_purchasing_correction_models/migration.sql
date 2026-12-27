ALTER TABLE "supplier_invoices" ADD COLUMN "reversalBusinessEventId" TEXT;
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoice_reversal_event_fkey"
  FOREIGN KEY ("organizationId", "reversalBusinessEventId") REFERENCES "business_events"("organizationId", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoice_reversal_state_check"
  CHECK ("reversalBusinessEventId" IS NULL OR (
    "status" = 'CANCELLED' AND "cancelledAt" IS NOT NULL AND "postedAt" IS NOT NULL
  ));
CREATE UNIQUE INDEX "supplier_invoice_reversal_event_key"
  ON "supplier_invoices"("organizationId", "reversalBusinessEventId");

-- Retain each original invoice number and fingerprint while enforcing one open incarnation.
DROP INDEX "supplier_invoices_organizationId_supplierId_invoiceNumber_key";
DROP INDEX "supplier_invoices_organizationId_duplicateFingerprint_key";
CREATE UNIQUE INDEX "supplier_invoices_active_number_key"
  ON "supplier_invoices"("organizationId", "supplierId", "invoiceNumber")
  WHERE "reversalBusinessEventId" IS NULL;
CREATE UNIQUE INDEX "supplier_invoices_active_fingerprint_key"
  ON "supplier_invoices"("organizationId", "duplicateFingerprint")
  WHERE "reversalBusinessEventId" IS NULL;
CREATE UNIQUE INDEX "supplier_invoice_lines_organizationId_id_key" ON "supplier_invoice_lines"("organizationId", "id");

CREATE TABLE "supplier_invoice_credits" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "supplierInvoiceId" TEXT NOT NULL,
  "supplierId" TEXT NOT NULL,
  "requestEventId" TEXT NOT NULL,
  "idempotencyKey" VARCHAR(191) NOT NULL,
  "creditNumber" TEXT NOT NULL,
  "normalizedCreditNumber" TEXT NOT NULL,
  "documentHash" VARCHAR(71) NOT NULL,
  "reason" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "subtotal" DECIMAL(14,2) NOT NULL,
  "taxAmount" DECIMAL(14,2) NOT NULL,
  "total" DECIMAL(14,2) NOT NULL,
  "creditDate" TIMESTAMP(3) NOT NULL,
  "preparedById" TEXT NOT NULL,
  "postedById" TEXT NOT NULL,
  "postedBusinessEventId" TEXT NOT NULL,
  "ledgerPostingBatchId" TEXT NOT NULL,
  "journalEntryId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "supplier_invoice_credits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supplier_invoice_credit_amount_check"
    CHECK ("subtotal" >= 0 AND "taxAmount" >= 0 AND "total" = "subtotal" + "taxAmount" AND "total" > 0),
  CONSTRAINT "supplier_invoice_credit_approver_check" CHECK ("preparedById" <> "postedById"),
  CONSTRAINT "supplier_invoice_credits_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "supplier_invoice_credits_invoice_fkey"
    FOREIGN KEY ("organizationId", "supplierInvoiceId") REFERENCES "supplier_invoices"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "supplier_invoice_credits_supplierId_fkey"
    FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "supplier_invoice_credits_organizationId_id_key" ON "supplier_invoice_credits"("organizationId", "id");
CREATE UNIQUE INDEX "supplier_invoice_credits_requestEventId_key" ON "supplier_invoice_credits"("requestEventId");
CREATE UNIQUE INDEX "supplier_invoice_credits_postedBusinessEventId_key" ON "supplier_invoice_credits"("postedBusinessEventId");
CREATE UNIQUE INDEX "supplier_invoice_credits_org_key" ON "supplier_invoice_credits"("organizationId", "idempotencyKey");
CREATE UNIQUE INDEX "supplier_invoice_credits_number_key"
  ON "supplier_invoice_credits"("organizationId", "supplierId", "normalizedCreditNumber");
CREATE UNIQUE INDEX "supplier_invoice_credits_document_key"
  ON "supplier_invoice_credits"("organizationId", "supplierId", "documentHash");
CREATE INDEX "supplier_invoice_credits_invoice_date_idx"
  ON "supplier_invoice_credits"("organizationId", "supplierInvoiceId", "creditDate");

CREATE TABLE "supplier_invoice_credit_lines" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "supplierInvoiceCreditId" TEXT NOT NULL,
  "supplierInvoiceLineId" TEXT NOT NULL,
  "netAmount" DECIMAL(14,2) NOT NULL,
  "taxAmount" DECIMAL(14,2) NOT NULL,
  CONSTRAINT "supplier_invoice_credit_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "supplier_invoice_credit_line_amount_check"
    CHECK ("netAmount" >= 0 AND "taxAmount" >= 0 AND "netAmount" + "taxAmount" > 0),
  CONSTRAINT "supplier_invoice_credit_lines_credit_fkey"
    FOREIGN KEY ("organizationId", "supplierInvoiceCreditId") REFERENCES "supplier_invoice_credits"("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "supplier_invoice_credit_lines_source_fkey"
    FOREIGN KEY ("organizationId", "supplierInvoiceLineId") REFERENCES "supplier_invoice_lines"("organizationId", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "supplier_invoice_credit_lines_source_key"
  ON "supplier_invoice_credit_lines"("organizationId", "supplierInvoiceCreditId", "supplierInvoiceLineId");
CREATE INDEX "supplier_invoice_credit_lines_line_idx"
  ON "supplier_invoice_credit_lines"("organizationId", "supplierInvoiceLineId");

-- A posted credit and its allocation lines constitute retained accounting evidence.
CREATE FUNCTION "stoquify_reject_invoice_credit_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted invoice credit evidence is append-only' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "supplier_invoice_credits_immutable" BEFORE UPDATE OR DELETE ON "supplier_invoice_credits"
  FOR EACH ROW EXECUTE FUNCTION "stoquify_reject_invoice_credit_mutation"();
CREATE TRIGGER "supplier_invoice_credit_lines_immutable" BEFORE UPDATE OR DELETE ON "supplier_invoice_credit_lines"
  FOR EACH ROW EXECUTE FUNCTION "stoquify_reject_invoice_credit_mutation"();

CREATE FUNCTION "stoquify_check_invoice_credit_source"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  credit "supplier_invoice_credits"%ROWTYPE;
  amounts RECORD;
BEGIN
  IF TG_TABLE_NAME = 'supplier_invoice_credits' THEN
    credit := NEW;
  ELSE
    SELECT * INTO STRICT credit FROM "supplier_invoice_credits"
    WHERE "organizationId" = NEW."organizationId" AND "id" = NEW."supplierInvoiceCreditId";
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "supplier_invoices" i
    WHERE i."organizationId" = credit."organizationId" AND i."id" = credit."supplierInvoiceId"
      AND i."supplierId" = credit."supplierId" AND i."currency" = credit."currency"
  ) THEN
    RAISE EXCEPTION 'Invoice credit supplier and currency must match its source invoice' USING ERRCODE = '23514';
  END IF;
  SELECT COUNT(*) AS count, SUM(l."netAmount") AS net, SUM(l."taxAmount") AS tax,
    BOOL_AND(i."supplierInvoiceId" = credit."supplierInvoiceId") AS source_matches
  INTO amounts
  FROM "supplier_invoice_credit_lines" l
  JOIN "supplier_invoice_lines" i ON i."organizationId" = l."organizationId" AND i."id" = l."supplierInvoiceLineId"
  WHERE l."organizationId" = credit."organizationId" AND l."supplierInvoiceCreditId" = credit."id";
  IF amounts.count = 0 OR amounts.net IS DISTINCT FROM credit."subtotal"
    OR amounts.tax IS DISTINCT FROM credit."taxAmount" OR amounts.source_matches IS DISTINCT FROM TRUE
  THEN
    RAISE EXCEPTION 'Invoice credit lines must reconcile to one source invoice and the credit totals' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "supplier_invoice_credit_header_source" AFTER INSERT ON "supplier_invoice_credits"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "stoquify_check_invoice_credit_source"();
CREATE CONSTRAINT TRIGGER "supplier_invoice_credit_line_source" AFTER INSERT ON "supplier_invoice_credit_lines"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "stoquify_check_invoice_credit_source"();
