BEGIN;

-- A native draft can be edited back to its original site or item. Retain the slot
-- until the native workflow cancels the draft or commits its supply.
CREATE FUNCTION guard_pending_shortage_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior site_shortage_decisions%ROWTYPE;
  pending BOOLEAN;
BEGIN
  SELECT * INTO prior FROM site_shortage_decisions WHERE id=NEW."previousDecisionId";
  IF prior."purchaseOrderId" IS NOT NULL THEN
    SELECT p."deletedAt" IS NULL AND p.status IN ('DRAFT','SUBMITTED') INTO pending
    FROM purchase_orders p WHERE p.id=prior."purchaseOrderId" AND p."organizationId"=NEW."organizationId" FOR SHARE;
  ELSIF prior."stockTransferId" IS NOT NULL THEN
    SELECT t."deletedAt" IS NULL AND t.status IN ('DRAFT','SUBMITTED','APPROVED') INTO pending
    FROM stock_transfers t WHERE t.id=prior."stockTransferId" AND t."organizationId"=NEW."organizationId" FOR SHARE;
  END IF;
  IF pending THEN RAISE EXCEPTION 'A shortage draft is still pending' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;

CREATE TRIGGER site_shortage_amended_document_guard BEFORE INSERT ON site_shortage_decisions
FOR EACH ROW WHEN (NEW."previousDecisionId" IS NOT NULL) EXECUTE FUNCTION guard_pending_shortage_document();

COMMIT;
