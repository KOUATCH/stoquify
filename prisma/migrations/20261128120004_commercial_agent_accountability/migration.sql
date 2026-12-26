BEGIN;

-- AlterTable
ALTER TABLE "commercial_agent_dispatches" ADD COLUMN     "acknowledgement" TEXT,
ADD COLUMN     "notes" TEXT;

-- AlterTable
ALTER TABLE "commercial_agent_settlements" ADD COLUMN     "evidenceReference" TEXT,
ADD COLUMN     "isCancelled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "commercial_agent_settlement_lines" ADD COLUMN     "awaitingQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
ADD COLUMN     "qualityQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "commercial_agent_assignments" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "sourceLocationId" TEXT,
    "locationId" TEXT,
    "contact" TEXT,
    "supervisorId" TEXT,
    "assignedById" TEXT NOT NULL,
    "effectiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commercial_agent_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commercial_agent_recalls" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "batchNumber" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commercial_agent_recalls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commercial_agent_cases" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "settlementId" TEXT,
    "dispatchId" TEXT,
    "posSessionId" TEXT,
    "category" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "openedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "resolutionEvidenceReference" TEXT,
    "businessDate" DATE NOT NULL,
    "itemId" TEXT,
    "batchNumber" TEXT,
    "quantity" DECIMAL(12,3),
    "amount" DECIMAL(14,2),
    "currency" TEXT,

    CONSTRAINT "commercial_agent_cases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "commercial_agent_assignments_organizationId_agentId_effecti_idx" ON "commercial_agent_assignments"("organizationId", "agentId", "effectiveAt");

-- CreateIndex
CREATE UNIQUE INDEX "commercial_agent_recalls_organizationId_itemId_batchNumber_key" ON "commercial_agent_recalls"("organizationId", "itemId", "batchNumber");

-- CreateIndex
CREATE INDEX "commercial_agent_cases_organizationId_agentId_resolvedAt_idx" ON "commercial_agent_cases"("organizationId", "agentId", "resolvedAt");

-- CreateIndex
CREATE UNIQUE INDEX "commercial_agent_cases_organizationId_reference_key" ON "commercial_agent_cases"("organizationId", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "commercial_agent_cases_organizationId_settlementId_category_key" ON "commercial_agent_cases"("organizationId", "settlementId", "category");

-- AddForeignKey
ALTER TABLE "commercial_agent_assignments" ADD CONSTRAINT "commercial_agent_assignments_organizationId_agentId_fkey" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_assignments" ADD CONSTRAINT "commercial_agent_assignments_organizationId_supervisorId_fkey" FOREIGN KEY ("organizationId", "supervisorId") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_assignments" ADD CONSTRAINT "commercial_agent_assignments_organizationId_assignedById_fkey" FOREIGN KEY ("organizationId", "assignedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_assignments" ADD CONSTRAINT "commercial_agent_assignments_organizationId_sourceLocation_fkey" FOREIGN KEY ("organizationId", "sourceLocationId") REFERENCES "locations"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_assignments" ADD CONSTRAINT "commercial_agent_assignments_organizationId_locationId_fkey" FOREIGN KEY ("organizationId", "locationId") REFERENCES "locations"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_recalls" ADD CONSTRAINT "commercial_agent_recalls_organizationId_createdById_fkey" FOREIGN KEY ("organizationId", "createdById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_recalls" ADD CONSTRAINT "commercial_agent_recalls_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_agentId_fkey" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_locationId_fkey" FOREIGN KEY ("organizationId", "locationId") REFERENCES "locations"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_settlementId_fkey" FOREIGN KEY ("organizationId", "settlementId") REFERENCES "commercial_agent_settlements"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_dispatchId_fkey" FOREIGN KEY ("organizationId", "dispatchId") REFERENCES "commercial_agent_dispatches"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_posSessionId_fkey" FOREIGN KEY ("posSessionId") REFERENCES "pos_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_openedById_fkey" FOREIGN KEY ("organizationId", "openedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "commercial_agent_cases_organizationId_resolvedById_fkey" FOREIGN KEY ("organizationId", "resolvedById") REFERENCES "users"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "commercial_agent_settlement_lines" ADD CONSTRAINT "agent_held_subsets_check"
  CHECK ("qualityQuantity" >= 0 AND "awaitingQuantity" >= 0 AND
    "expiredQuantity" + "qualityQuantity" + "awaitingQuantity" <= "damagedQuantity");
ALTER TABLE "commercial_agent_settlements" ADD CONSTRAINT "agent_cancel_rejected_only"
  CHECK (NOT "isCancelled" OR ("status" = 'REJECTED' AND "countedCash" = 0 AND "reviewNote" IS NOT NULL));
ALTER TABLE "commercial_agent_cases" ADD CONSTRAINT "agent_case_resolution_check" CHECK (
  ("resolvedAt" IS NULL AND "resolvedById" IS NULL AND "resolutionNote" IS NULL AND "resolutionEvidenceReference" IS NULL) OR
  ("resolvedAt" IS NOT NULL AND "resolvedById" IS NOT NULL AND "resolutionNote" IS NOT NULL AND btrim("resolutionNote") <> '')
);

-- Preserve the actual signed quantities and the original cash evidence after submission.
-- Allow only one review transition and an independent follow-up on an approved exception.
CREATE FUNCTION commercial_agent_retain_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'commercial_agent_settlements' THEN
    IF OLD."status" = 'SUBMITTED' AND NEW."status" IN ('APPROVED','REJECTED')
       AND (to_jsonb(OLD) - ARRAY['status','reviewedById','reviewedAt','reviewNote','stockEventId','isCancelled']) =
           (to_jsonb(NEW) - ARRAY['status','reviewedById','reviewedAt','reviewNote','stockEventId','isCancelled']) THEN
      RETURN NEW;
    END IF;
    IF OLD."status" = 'APPROVED' AND OLD."resolvedAt" IS NULL AND NEW."resolvedAt" IS NOT NULL
       AND (to_jsonb(OLD) - ARRAY['resolvedById','resolvedAt','resolutionNote']) =
           (to_jsonb(NEW) - ARRAY['resolvedById','resolvedAt','resolutionNote']) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'commercial_agent_cases' THEN
    IF OLD."resolvedAt" IS NULL AND NEW."resolvedAt" IS NOT NULL
       AND (to_jsonb(OLD) - ARRAY['resolvedById','resolvedAt','resolutionNote','resolutionEvidenceReference']) =
           (to_jsonb(NEW) - ARRAY['resolvedById','resolvedAt','resolutionNote','resolutionEvidenceReference']) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'commercial_agent_dispatch_lines' THEN
    IF NEW."remainingQuantity" <= OLD."remainingQuantity"
       AND (to_jsonb(OLD) - 'remainingQuantity') = (to_jsonb(NEW) - 'remainingQuantity') THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Retained commercial agent evidence cannot be changed' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER "agent_settlements_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_settlements"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_settlement_lines_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_settlement_lines"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_carryovers_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_carryovers"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_carryover_lines_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_carryover_lines"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_assignments_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_assignments"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_activities_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_activities"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_cases_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_cases"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_recalls_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_recalls"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();
CREATE TRIGGER "agent_dispatch_lines_retain" BEFORE UPDATE OR DELETE ON "commercial_agent_dispatch_lines"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_evidence();

COMMIT;
