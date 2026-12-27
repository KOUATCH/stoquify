BEGIN;
-- CreateEnum
CREATE TYPE "TransferDamageStatus" AS ENUM ('QUARANTINED', 'DISCARD_REQUESTED', 'RELEASED', 'WRITTEN_OFF');

-- CreateEnum
CREATE TYPE "TransferDamageOperation" AS ENUM ('INTAKE', 'REQUEST_DISCARD', 'RELEASE', 'WRITE_OFF');

-- AlterTable
ALTER TABLE "inventory_levels" ADD COLUMN     "quantityQuarantined" DECIMAL(12,3) NOT NULL DEFAULT 0,
ADD COLUMN     "quarantinedValue" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "stock_transfer_damages" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "allocationId" TEXT NOT NULL,
    "destinationLocationId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "carryingValue" DECIMAL(14,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "status" "TransferDamageStatus" NOT NULL DEFAULT 'QUARANTINED',
    "reportedById" TEXT NOT NULL,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "releaseMovementId" TEXT,
    "adjustmentId" TEXT,
    "journalEntryId" TEXT,
    "periodId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_damages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_transfer_damage_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "operation" "TransferDamageOperation" NOT NULL,
    "reason" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "appliedStatus" "TransferDamageStatus" NOT NULL,
    "transferUpdatedAt" TIMESTAMP(3) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_damage_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_damages_releaseMovementId_key" ON "stock_transfer_damages"("releaseMovementId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_damages_adjustmentId_key" ON "stock_transfer_damages"("adjustmentId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_damages_journalEntryId_key" ON "stock_transfer_damages"("journalEntryId");

-- CreateIndex
CREATE INDEX "transfer_damage_allocation_idx" ON "stock_transfer_damages"("organizationId", "allocationId");

-- CreateIndex
CREATE INDEX "transfer_damage_site_status_idx" ON "stock_transfer_damages"("organizationId", "destinationLocationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_damage_org_id_key" ON "stock_transfer_damages"("organizationId", "id");

-- CreateIndex
CREATE INDEX "transfer_damage_event_history_idx" ON "stock_transfer_damage_events"("caseId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_damage_event_request_key" ON "stock_transfer_damage_events"("organizationId", "requestId");

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "transfer_damage_allocation_fkey" FOREIGN KEY ("organizationId", "itemId", "allocationId") REFERENCES "stock_transfer_allocations"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "transfer_damage_destination_fkey" FOREIGN KEY ("organizationId", "destinationLocationId") REFERENCES "locations"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "transfer_damage_reporter_fkey" FOREIGN KEY ("organizationId", "reportedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "transfer_damage_reviewer_fkey" FOREIGN KEY ("organizationId", "reviewedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "stock_transfer_damages_releaseMovementId_fkey" FOREIGN KEY ("releaseMovementId") REFERENCES "inventory_transactions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "stock_transfer_damages_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "stock_adjustments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "stock_transfer_damages_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damages" ADD CONSTRAINT "transfer_damage_period_fkey" FOREIGN KEY ("organizationId", "periodId") REFERENCES "accounting_periods"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damage_events" ADD CONSTRAINT "transfer_damage_event_case_fkey" FOREIGN KEY ("organizationId", "caseId") REFERENCES "stock_transfer_damages"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_damage_events" ADD CONSTRAINT "transfer_damage_event_actor_fkey" FOREIGN KEY ("organizationId", "actorId") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE inventory_levels ADD CONSTRAINT inventory_quarantine_balance CHECK (
  "quantityQuarantined" >= 0 AND "quarantinedValue" >= 0 AND ("quantityQuarantined" > 0 OR "quarantinedValue" = 0)
);
ALTER TABLE stock_transfer_damages ADD CONSTRAINT transfer_damage_scope_check CHECK (
  quantity > 0 AND "carryingValue" >= 0 AND currency ~ '^[A-Z]{3}$'
  AND ("reportedById" IS DISTINCT FROM "reviewedById")
  AND (("reviewedById" IS NULL AND "reviewedAt" IS NULL AND status = 'QUARANTINED')
    OR ("reviewedById" IS NOT NULL AND "reviewedAt" IS NOT NULL AND status <> 'QUARANTINED'))
  AND (("releaseMovementId" IS NOT NULL) = (status='RELEASED'))
  AND (("adjustmentId" IS NOT NULL) = (status='WRITTEN_OFF'))
  AND (status='WRITTEN_OFF' OR ("periodId" IS NULL AND "journalEntryId" IS NULL))
);
ALTER TABLE stock_transfer_damage_events ADD CONSTRAINT transfer_damage_event_decision_check CHECK (
  length(trim(reason)) > 0 AND length(trim("requestId")) > 0 AND length(trim("requestHash")) > 0 AND
  ((operation='INTAKE' AND "appliedStatus"='QUARANTINED') OR (operation='REQUEST_DISCARD' AND "appliedStatus"='DISCARD_REQUESTED')
   OR (operation='RELEASE' AND "appliedStatus"='RELEASED') OR (operation='WRITE_OFF' AND "appliedStatus"='WRITTEN_OFF'))
);
CREATE FUNCTION preserve_transfer_damage_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR TG_TABLE_NAME='stock_transfer_damage_events' THEN
    RAISE EXCEPTION 'Transfer damage evidence must be retained' USING ERRCODE='23514';
  END IF;
  IF (NEW.id,NEW."organizationId",NEW."itemId",NEW."allocationId",NEW."destinationLocationId",NEW.quantity,NEW."carryingValue",NEW.currency,NEW."reportedById",NEW."createdAt")
    IS DISTINCT FROM (OLD.id,OLD."organizationId",OLD."itemId",OLD."allocationId",OLD."destinationLocationId",OLD.quantity,OLD."carryingValue",OLD.currency,OLD."reportedById",OLD."createdAt") THEN
    RAISE EXCEPTION 'Original quarantined custody is immutable' USING ERRCODE='23514';
  END IF;
  IF OLD.status='RELEASED' OR
     (OLD.status='QUARANTINED' AND NEW.status NOT IN ('RELEASED','DISCARD_REQUESTED')) OR
     (OLD.status='DISCARD_REQUESTED' AND (NEW.status <> 'WRITTEN_OFF' OR (OLD."reviewedById",OLD."reviewedAt") IS DISTINCT FROM (NEW."reviewedById",NEW."reviewedAt"))) OR
     (OLD.status='WRITTEN_OFF' AND (OLD."periodId" IS NOT NULL OR NEW."periodId" IS NULL OR
       (to_jsonb(OLD)-'periodId'-'journalEntryId') IS DISTINCT FROM (to_jsonb(NEW)-'periodId'-'journalEntryId'))) THEN
    RAISE EXCEPTION 'Invalid damage disposition transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transfer_damage_retention BEFORE UPDATE OR DELETE ON stock_transfer_damages FOR EACH ROW EXECUTE FUNCTION preserve_transfer_damage_evidence();
CREATE TRIGGER transfer_damage_event_retention BEFORE UPDATE OR DELETE ON stock_transfer_damage_events FOR EACH ROW EXECUTE FUNCTION preserve_transfer_damage_evidence();

-- Intake and release have different physical meanings. Never mix quarantine with sellable weighted-average stock.
CREATE FUNCTION check_transfer_damage_quarantine() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE site_id text; item_id text; custody numeric; carrying numeric; expected_quantity numeric; expected_value numeric;
BEGIN
  IF TG_TABLE_NAME='inventory_levels' THEN
    site_id := NEW."locationId"; item_id := NEW."itemId";
  ELSE
    site_id := NEW."destinationLocationId"; item_id := NEW."itemId";
  END IF;
  SELECT "quantityQuarantined","quarantinedValue" INTO custody,carrying FROM inventory_levels WHERE "locationId"=site_id AND "itemId"=item_id;
  SELECT COALESCE(SUM(quantity),0),COALESCE(SUM("carryingValue"),0) INTO expected_quantity,expected_value FROM stock_transfer_damages
    WHERE "destinationLocationId"=site_id AND "itemId"=item_id AND status IN ('QUARANTINED','DISCARD_REQUESTED');
  IF (COALESCE(custody,0),COALESCE(carrying,0)) IS DISTINCT FROM (expected_quantity,expected_value) THEN
    RAISE EXCEPTION 'Quarantined quantity and carrying value must match open cases at the destination' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER transfer_damage_quarantine_case AFTER INSERT OR UPDATE ON stock_transfer_damages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_transfer_damage_quarantine();
CREATE CONSTRAINT TRIGGER transfer_damage_quarantine_level AFTER UPDATE OF "quantityQuarantined","quarantinedValue" ON inventory_levels DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_transfer_damage_quarantine();
CREATE CONSTRAINT TRIGGER transfer_damage_quarantine_new_level AFTER INSERT ON inventory_levels DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."quantityQuarantined"<>0 OR NEW."quarantinedValue"<>0) EXECUTE FUNCTION check_transfer_damage_quarantine();

CREATE FUNCTION check_transfer_damage_proof() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c stock_transfer_damages%ROWTYPE;
BEGIN
  SELECT * INTO c FROM stock_transfer_damages WHERE id=NEW.id;
  IF NOT EXISTS (SELECT 1 FROM stock_transfer_allocations a JOIN stock_transfers t ON t.id=a."transferId" AND t."organizationId"=a."organizationId"
    WHERE a.id=c."allocationId" AND a."organizationId"=c."organizationId" AND a."itemId"=c."itemId" AND c.currency=a.currency
      AND t."toLocationId"=c."destinationLocationId") OR
    (c.status='RELEASED' AND NOT EXISTS (SELECT 1 FROM inventory_transactions m WHERE m.id=c."releaseMovementId" AND
      m."organizationId"=c."organizationId" AND m."itemId"=c."itemId" AND m."locationId"=c."destinationLocationId" AND
      m.type='TRANSFER_IN' AND m.quantity=c.quantity AND m."totalCost"=c."carryingValue")) OR
    (c.status='WRITTEN_OFF' AND (c."periodId" IS NULL OR ((c."carryingValue" > 0) <> (c."journalEntryId" IS NOT NULL)) OR
      NOT EXISTS (SELECT 1 FROM stock_adjustments a WHERE a.id=c."adjustmentId" AND a."organizationId"=c."organizationId" AND a."locationId"=c."destinationLocationId" AND
        a.status='COMPLETED' AND a.type='WRITE_OFF' AND a.metadata->>'source'='TRANSFER_DAMAGE' AND a.metadata->>'caseId'=c.id) OR
      (c."journalEntryId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.id=c."journalEntryId" AND j."organizationId"=c."organizationId"
        AND j.status='POSTED' AND j."sourceId"=c."adjustmentId" AND j."sourceType"='STOCK_ADJUSTMENT')))) THEN
    RAISE EXCEPTION 'Damage case must retain its original allocation and disposition proof' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER transfer_damage_final_proof AFTER INSERT OR UPDATE ON stock_transfer_damages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_transfer_damage_proof();
COMMIT;
