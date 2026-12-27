BEGIN;
-- CreateEnum
CREATE TYPE "TransferShortageStatus" AS ENUM ('REPORTED', 'CONFIRMED', 'DISMISSED', 'WRITTEN_OFF');

-- CreateEnum
CREATE TYPE "TransferShortageOperation" AS ENUM ('REPORT', 'CONFIRM', 'DISMISS', 'WRITE_OFF');

-- AlterEnum
ALTER TYPE "SerialStatus" ADD VALUE 'WRITTEN_OFF';

-- AlterTable
ALTER TABLE "stock_transfer_lines" ADD COLUMN     "disposedQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "stock_transfer_allocations" ADD COLUMN     "disposedQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
ADD COLUMN     "disposedValue" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "stock_transfer_shortages" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "allocationId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "status" "TransferShortageStatus" NOT NULL DEFAULT 'REPORTED',
    "reportedById" TEXT NOT NULL,
    "confirmedById" TEXT,
    "confirmedReceived" DECIMAL(12,3),
    "confirmedDisposed" DECIMAL(12,3),
    "postedValue" DECIMAL(14,2),
    "adjustmentId" TEXT,
    "journalEntryId" TEXT,
    "periodId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_shortages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_transfer_shortage_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "operation" "TransferShortageOperation" NOT NULL,
    "reason" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "appliedStatus" "TransferShortageStatus" NOT NULL,
    "transferUpdatedAt" TIMESTAMP(3) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_shortage_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_shortages_adjustmentId_key" ON "stock_transfer_shortages"("adjustmentId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_shortages_journalEntryId_key" ON "stock_transfer_shortages"("journalEntryId");

-- CreateIndex
CREATE INDEX "transfer_shortage_allocation_idx" ON "stock_transfer_shortages"("organizationId", "allocationId");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_shortage_org_id_key" ON "stock_transfer_shortages"("organizationId", "id");

-- CreateIndex
CREATE INDEX "transfer_shortage_event_history_idx" ON "stock_transfer_shortage_events"("caseId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_shortage_event_request_key" ON "stock_transfer_shortage_events"("organizationId", "requestId");

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "transfer_shortage_allocation_fkey" FOREIGN KEY ("organizationId", "itemId", "allocationId") REFERENCES "stock_transfer_allocations"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "transfer_shortage_reporter_fkey" FOREIGN KEY ("organizationId", "reportedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "transfer_shortage_confirmer_fkey" FOREIGN KEY ("organizationId", "confirmedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "stock_transfer_shortages_adjustmentId_fkey" FOREIGN KEY ("adjustmentId") REFERENCES "stock_adjustments"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "stock_transfer_shortages_journalEntryId_fkey" FOREIGN KEY ("journalEntryId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "transfer_shortage_period_fkey" FOREIGN KEY ("organizationId", "periodId") REFERENCES "accounting_periods"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortage_events" ADD CONSTRAINT "transfer_shortage_event_case_fkey" FOREIGN KEY ("organizationId", "caseId") REFERENCES "stock_transfer_shortages"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_shortage_events" ADD CONSTRAINT "transfer_shortage_event_actor_fkey" FOREIGN KEY ("organizationId", "actorId") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Preserve the signed dispatch while permitting only monotonic receipt or disposition settlement.
CREATE OR REPLACE FUNCTION preserve_transfer_allocation_history() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_TABLE_NAME = 'stock_transfer_allocation_receipts' THEN
    RAISE EXCEPTION 'Posted stock custody evidence is immutable' USING ERRCODE = '23514';
  END IF;
  IF (to_jsonb(NEW) - 'receivedQuantity' - 'receivedValue' - 'disposedQuantity' - 'disposedValue') IS DISTINCT FROM
     (to_jsonb(OLD) - 'receivedQuantity' - 'receivedValue' - 'disposedQuantity' - 'disposedValue')
     OR NEW."receivedQuantity" < OLD."receivedQuantity" OR NEW."receivedValue" < OLD."receivedValue"
     OR NEW."disposedQuantity" < OLD."disposedQuantity" OR NEW."disposedValue" < OLD."disposedValue" THEN
    RAISE EXCEPTION 'Original stock dispatch allocation must be retained' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_settlement_check" CHECK (
  "disposedQuantity" >= 0 AND "disposedValue" >= 0 AND ("disposedQuantity" > 0 OR "disposedValue" = 0)
  AND "receivedQuantity" + "disposedQuantity" <= "dispatchedQuantity"
  AND "receivedValue" + "disposedValue" = ROUND("dispatchedValue" * ("receivedQuantity" + "disposedQuantity") / "dispatchedQuantity", 2)
  AND ("serialId" IS NULL OR "disposedQuantity" IN (0, 1))
);
-- Ordinary historical lines sometimes contain anomalous legacy movement quantities; constrain only new dispositions.
ALTER TABLE "stock_transfer_lines" ADD CONSTRAINT "transfer_line_disposition_check" CHECK (
  "disposedQuantity" >= 0 AND ("disposedQuantity" = 0 OR "disposedQuantity" + "receivedQuantity" <= "shippedQuantity")
);
ALTER TABLE "stock_transfer_shortages" ADD CONSTRAINT "transfer_shortage_scope_check" CHECK (
  quantity > 0 AND ("confirmedById" IS NULL OR "reportedById" <> "confirmedById")
  AND (status NOT IN ('CONFIRMED', 'WRITTEN_OFF') OR ("confirmedById" IS NOT NULL AND "confirmedReceived" IS NOT NULL AND "confirmedDisposed" IS NOT NULL))
  AND ((status = 'WRITTEN_OFF' AND "postedValue" IS NOT NULL AND "postedValue" >= 0 AND "periodId" IS NOT NULL AND "adjustmentId" IS NOT NULL
        AND (("postedValue" > 0) = ("journalEntryId" IS NOT NULL)))
    OR (status <> 'WRITTEN_OFF' AND "postedValue" IS NULL AND "periodId" IS NULL AND "adjustmentId" IS NULL AND "journalEntryId" IS NULL))
);
CREATE UNIQUE INDEX "transfer_shortage_active_allocation_key" ON "stock_transfer_shortages" ("allocationId") WHERE status IN ('REPORTED','CONFIRMED');
CREATE FUNCTION preserve_transfer_shortage_evidence() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_TABLE_NAME = 'stock_transfer_shortage_events' OR OLD.status IN ('WRITTEN_OFF','DISMISSED') THEN
    RAISE EXCEPTION 'Posted transfer loss evidence is immutable' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW."organizationId", NEW."itemId", NEW."allocationId", NEW."reportedById", NEW.quantity, NEW."createdAt")
     IS DISTINCT FROM (OLD.id, OLD."organizationId", OLD."itemId", OLD."allocationId", OLD."reportedById", OLD.quantity, OLD."createdAt")
     OR NEW.status = 'REPORTED' OR (NEW.status = 'WRITTEN_OFF' AND OLD.status <> 'CONFIRMED') THEN
    RAISE EXCEPTION 'Invalid transfer shortage transition' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'WRITTEN_OFF' AND (
    NOT EXISTS (SELECT 1 FROM stock_adjustments WHERE id = NEW."adjustmentId" AND "organizationId" = NEW."organizationId" AND status = 'COMPLETED' AND type = 'WRITE_OFF')
    OR (NEW."journalEntryId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW."journalEntryId" AND "organizationId" = NEW."organizationId" AND status = 'POSTED' AND "sourceId" = NEW."adjustmentId"))
  ) THEN
    RAISE EXCEPTION 'Write-off evidence must match the tenant adjustment and posting' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "transfer_shortage_preserve_case" BEFORE UPDATE OR DELETE ON "stock_transfer_shortages" FOR EACH ROW EXECUTE FUNCTION preserve_transfer_shortage_evidence();
CREATE TRIGGER "transfer_shortage_preserve_events" BEFORE UPDATE OR DELETE ON "stock_transfer_shortage_events" FOR EACH ROW EXECUTE FUNCTION preserve_transfer_shortage_evidence();
COMMIT;
