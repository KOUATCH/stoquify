BEGIN;

ALTER TABLE "commercial_agent_dispatch_lines"
  ADD COLUMN "batchNumber" TEXT,
  ADD COLUMN "expiryDate" DATE,
  ADD COLUMN "serialNumber" TEXT,
  ADD CONSTRAINT "agent_dispatch_trace_check" CHECK (
    ("batchNumber" IS NULL OR btrim("batchNumber") <> '') AND
    ("serialNumber" IS NULL OR (btrim("serialNumber") <> '' AND "quantity" = 1 AND "remainingQuantity" IN (0, 1)))
  );

-- Keep the total held quantity compatible with historical settlements and finance evidence.
ALTER TABLE "commercial_agent_settlement_lines"
  ADD COLUMN "expiredQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "agent_settlement_expired_check" CHECK ("expiredQuantity" BETWEEN 0 AND "damagedQuantity");

ALTER TABLE "commercial_agent_settlements"
  ADD COLUMN "replacesId" TEXT,
  ADD COLUMN "returnsInspected" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "resolvedAt" TIMESTAMP(3),
  ADD COLUMN "resolvedById" TEXT,
  ADD COLUMN "resolutionNote" TEXT,
  ADD CONSTRAINT "agent_settlements_replaces_key" UNIQUE ("organizationId", "replacesId"),
  ADD CONSTRAINT "agent_settlements_replaces_fk" FOREIGN KEY ("organizationId", "replacesId") REFERENCES "commercial_agent_settlements" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "agent_settlements_resolver_fk" FOREIGN KEY ("organizationId", "resolvedById") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "agent_settlements_follow_up_check" CHECK (
    "replacesId" IS DISTINCT FROM "id" AND (
      ("resolvedAt" IS NULL AND "resolvedById" IS NULL AND "resolutionNote" IS NULL)
      OR ("status" = 'APPROVED' AND "exceptionNote" IS NOT NULL AND "resolvedAt" IS NOT NULL
          AND "resolvedById" IS NOT NULL AND "resolvedById" <> "submittedById"
          AND "resolutionNote" IS NOT NULL AND btrim("resolutionNote") <> '')
    )
  );

CREATE TABLE "commercial_agent_carryovers" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "businessDate" DATE NOT NULL,
  "approvedById" TEXT NOT NULL,
  "reason" TEXT NOT NULL CHECK (btrim("reason") <> ''),
  "payloadHash" TEXT NOT NULL CHECK ("payloadHash" ~ '^[0-9a-f]{64}$'),
  "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_carryovers_scope_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "agent_carryovers_day_key" UNIQUE ("organizationId", "agentId", "businessDate"),
  CONSTRAINT "agent_carryovers_agent_fk" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_carryovers_approver_fk" FOREIGN KEY ("organizationId", "approvedById") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE "commercial_agent_carryover_lines" (
  "organizationId" TEXT NOT NULL,
  "carryoverId" TEXT NOT NULL,
  "dispatchLineId" TEXT NOT NULL,
  "quantity" DECIMAL(12,3) NOT NULL CHECK ("quantity" > 0),
  PRIMARY KEY ("carryoverId", "dispatchLineId"),
  CONSTRAINT "agent_carry_lines_carryover_fk" FOREIGN KEY ("organizationId", "carryoverId") REFERENCES "commercial_agent_carryovers" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_carry_lines_dispatch_fk" FOREIGN KEY ("organizationId", "dispatchLineId") REFERENCES "commercial_agent_dispatch_lines" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "agent_carry_lines_dispatch_idx" ON "commercial_agent_carryover_lines" ("organizationId", "dispatchLineId");

CREATE TABLE "commercial_agent_activities" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL,
  "reason" TEXT NOT NULL CHECK (btrim("reason") <> ''),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_activities_agent_fk" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_activities_actor_fk" FOREIGN KEY ("organizationId", "actorId") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "agent_activities_agent_idx" ON "commercial_agent_activities" ("organizationId", "agentId", "createdAt");

COMMIT;
