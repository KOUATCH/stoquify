BEGIN;

CREATE TABLE site_shortage_draft_requests (
  id TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL CHECK (length("requestHash")=64),
  kind TEXT NOT NULL CHECK (kind IN ('PURCHASE_ORDER','TRANSFER')),
  "documentId" TEXT NOT NULL,
  "documentNumber" TEXT NOT NULL,
  grouped BOOLEAN NOT NULL,
  "lineCount" INTEGER NOT NULL CHECK ("lineCount" BETWEEN 1 AND 100),
  "reviewedInput" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CONSTRAINT site_shortage_group_scope_check CHECK ((grouped AND "reviewedInput" IS NOT NULL) OR (NOT grouped AND "lineCount"=1 AND "reviewedInput" IS NULL)),
  CONSTRAINT site_shortage_group_request_key UNIQUE ("organizationId","requestId"),
  CONSTRAINT site_shortage_group_document_key UNIQUE ("organizationId",kind,"documentId")
);

INSERT INTO site_shortage_draft_requests
  (id,"organizationId","locationId","actorId","requestId","requestHash",kind,"documentId","documentNumber",grouped,"lineCount","createdAt")
SELECT id,"organizationId","locationId","actorId","requestId","requestHash",kind,coalesce("purchaseOrderId","stockTransferId"),"documentNumber",FALSE,1,"createdAt"
FROM site_shortage_decisions;

ALTER TABLE site_shortage_decisions
  ADD COLUMN "draftRequestId" TEXT,
  ADD COLUMN "nativeLineId" TEXT,
  ADD CONSTRAINT site_shortage_decision_group_fk FOREIGN KEY ("draftRequestId") REFERENCES site_shortage_draft_requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT site_shortage_decision_group_pair_check CHECK (("draftRequestId" IS NULL)=("nativeLineId" IS NULL)),
  DROP CONSTRAINT "site_shortage_decisions_purchaseOrderId_key",
  DROP CONSTRAINT "site_shortage_decisions_stockTransferId_key";

CREATE INDEX site_shortage_decision_po_idx ON site_shortage_decisions("purchaseOrderId");
CREATE INDEX site_shortage_decision_transfer_idx ON site_shortage_decisions("stockTransferId");
CREATE UNIQUE INDEX site_shortage_decision_group_item_key ON site_shortage_decisions("draftRequestId","itemId");
CREATE UNIQUE INDEX site_shortage_decision_group_line_key ON site_shortage_decisions("draftRequestId","nativeLineId");

CREATE FUNCTION claim_site_shortage_native_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  claim site_shortage_draft_requests%ROWTYPE;
  native_id TEXT;
BEGIN
  native_id := coalesce(NEW."purchaseOrderId",NEW."stockTransferId");
  IF NEW."draftRequestId" IS NULL THEN
    INSERT INTO site_shortage_draft_requests
      (id,"organizationId","locationId","actorId","requestId","requestHash",kind,"documentId","documentNumber",grouped,"lineCount")
    VALUES (NEW.id,NEW."organizationId",NEW."locationId",NEW."actorId",NEW."requestId",NEW."requestHash",NEW.kind,native_id,NEW."documentNumber",FALSE,1);
    RETURN NEW;
  END IF;

  SELECT * INTO claim FROM site_shortage_draft_requests WHERE id=NEW."draftRequestId";
  IF NOT FOUND OR NOT claim.grouped OR claim."organizationId"<>NEW."organizationId"
     OR claim."locationId"<>NEW."locationId" OR claim."actorId"<>NEW."actorId" OR claim.kind<>NEW.kind
     OR claim."documentId"<>native_id OR claim."documentNumber"<>NEW."documentNumber" OR claim."requestHash"<>NEW."requestHash"
     OR NEW.kind='PURCHASE_ORDER' AND NOT EXISTS (
       SELECT 1 FROM purchase_order_lines l WHERE l.id=NEW."nativeLineId" AND l."purchaseOrderId"=native_id
         AND l."itemId"=NEW."itemId" AND l."orderedQuantity"=NEW.quantity)
     OR NEW.kind='TRANSFER' AND NOT EXISTS (
       SELECT 1 FROM stock_transfer_lines l WHERE l.id=NEW."nativeLineId" AND l."transferId"=native_id
         AND l."itemId"=NEW."itemId" AND l."requestedQuantity"=NEW.quantity)
  THEN RAISE EXCEPTION 'Grouped shortage lacks a matching native line and request' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;

CREATE TRIGGER site_shortage_native_document_claim BEFORE INSERT ON site_shortage_decisions
FOR EACH ROW EXECUTE FUNCTION claim_site_shortage_native_document();

CREATE FUNCTION retain_site_shortage_draft_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A shortage draft request is retained evidence' USING ERRCODE='23514';
END; $$;

CREATE TRIGGER site_shortage_draft_request_immutable BEFORE UPDATE OR DELETE ON site_shortage_draft_requests
FOR EACH ROW EXECUTE FUNCTION retain_site_shortage_draft_request();

CREATE FUNCTION verify_site_shortage_group_complete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM site_shortage_decisions WHERE "draftRequestId"=NEW.id)<>NEW."lineCount"
     OR NEW.kind='PURCHASE_ORDER' AND (SELECT count(*) FROM purchase_order_lines WHERE "purchaseOrderId"=NEW."documentId")<>NEW."lineCount"
     OR NEW.kind='TRANSFER' AND (SELECT count(*) FROM stock_transfer_lines WHERE "transferId"=NEW."documentId")<>NEW."lineCount"
  THEN
    RAISE EXCEPTION 'Grouped shortage lacks all reviewed lines' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;

CREATE CONSTRAINT TRIGGER site_shortage_group_complete AFTER INSERT ON site_shortage_draft_requests
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.grouped) EXECUTE FUNCTION verify_site_shortage_group_complete();

COMMIT;
