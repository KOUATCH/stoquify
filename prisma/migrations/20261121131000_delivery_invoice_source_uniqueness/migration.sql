BEGIN;
-- Deploy after all native billing/read paths consume the outcome collection. Full-order writers are still fenced by the retained per-order mode.
LOCK TABLE delivery_billing_outcomes,customer_receivable_documents IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgname='trade_billing_mode_guard' AND tgrelid='delivery_billing_outcomes'::regclass AND tgenabled='O') OR
    NOT EXISTS (SELECT FROM pg_trigger WHERE tgname='trade_receivable_source_guard' AND tgrelid='customer_receivable_documents'::regclass AND tgenabled='O') OR
    EXISTS (SELECT FROM delivery_billing_outcomes b LEFT JOIN delivery_invoice_order_modes m ON m."salesOrderId"=b."salesOrderId" AND m."organizationId"=b."organizationId" WHERE m."wholeOrder" IS DISTINCT FROM (b."invoiceSourceKey" IS NULL))
    THEN RAISE EXCEPTION 'Invoice source fences and existing order modes must be reconciled before relaxing uniqueness'; END IF;
END $$;
-- The nullable source discriminator retained in the immutable receivable metadata must agree with the database billing row.
CREATE FUNCTION protect_trade_receivable_source_key() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN
  IF NEW."deliveryBillingOutcomeId" IS NOT NULL AND NOT EXISTS (SELECT FROM delivery_billing_outcomes b WHERE b.id=NEW."deliveryBillingOutcomeId" AND b."organizationId"=NEW."organizationId" AND b."salesOrderId"=NEW."sourceSalesOrderId"
    AND b."invoiceSourceKey" IS NOT DISTINCT FROM (NEW.metadata->>'invoiceSourceKey')) THEN RAISE EXCEPTION 'Receivable must retain its billing source key' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trade_receivable_source_key_guard BEFORE INSERT ON customer_receivable_documents FOR EACH ROW EXECUTE FUNCTION protect_trade_receivable_source_key();
CREATE INDEX delivery_bill_ar_lookup_idx ON delivery_billing_outcomes("organizationId","customerReceivableDocumentId") WHERE "customerReceivableDocumentId" IS NOT NULL;
CREATE INDEX receivable_trade_metadata_idx ON customer_receivable_documents("organizationId",(metadata->>'billingOutcomeId')) WHERE version=1 AND metadata->>'billingOutcomeId' IS NOT NULL;
CREATE UNIQUE INDEX delivery_bills_whole_order_key ON delivery_billing_outcomes("salesOrderId") WHERE "invoiceSourceKey" IS NULL;
CREATE UNIQUE INDEX receivable_legacy_order_version_key ON customer_receivable_documents("organizationId","sourceSalesOrderId",version) WHERE "deliveryBillingOutcomeId" IS NULL OR metadata->>'invoiceSourceKey' IS NULL;
DROP INDEX "delivery_billing_outcomes_salesOrderId_key";
DROP INDEX "customer_receivable_documents_source_version_key";
COMMIT;
