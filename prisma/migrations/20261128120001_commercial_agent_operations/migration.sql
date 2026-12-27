BEGIN;

CREATE TYPE "CommercialAgentSettlementStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED');

CREATE TABLE "commercial_agents" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "custodyLocationId" TEXT NOT NULL,
  "quarantineLocationId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "commercial_agents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "commercial_agents_custody_key" UNIQUE ("custodyLocationId"),
  CONSTRAINT "commercial_agents_quarantine_key" UNIQUE ("quarantineLocationId"),
  CONSTRAINT "commercial_agents_organization_code_key" UNIQUE ("organizationId", "code"),
  CONSTRAINT "commercial_agents_organization_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "commercial_agents_identity_check" CHECK (btrim("name") <> '' AND btrim("code") <> '' AND "code" = upper("code")),
  CONSTRAINT "commercial_agents_locations_check" CHECK ("custodyLocationId" <> "quarantineLocationId"),
  CONSTRAINT "commercial_agents_organization_fk" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agents_custody_fk" FOREIGN KEY ("organizationId", "custodyLocationId") REFERENCES "locations" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agents_quarantine_fk" FOREIGN KEY ("organizationId", "quarantineLocationId") REFERENCES "locations" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agents_creator_fk" FOREIGN KEY ("organizationId", "createdById") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE "commercial_agent_dispatches" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "sourceLocationId" TEXT NOT NULL,
  "businessDate" DATE NOT NULL,
  "reference" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "stockEventId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "commercial_agent_dispatches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "commercial_agent_dispatches_reference_key" UNIQUE ("organizationId", "reference"),
  CONSTRAINT "commercial_agent_dispatches_organization_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "commercial_agent_dispatches_request_check" CHECK (btrim("reference") <> '' AND "payloadHash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "commercial_agent_dispatches_agent_fk" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_dispatches_source_fk" FOREIGN KEY ("organizationId", "sourceLocationId") REFERENCES "locations" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_dispatches_actor_fk" FOREIGN KEY ("organizationId", "actorId") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "commercial_agent_dispatches_agent_day_idx" ON "commercial_agent_dispatches" ("organizationId", "agentId", "businessDate");
CREATE INDEX "commercial_agent_dispatches_site_day_idx" ON "commercial_agent_dispatches" ("organizationId", "sourceLocationId", "businessDate");

CREATE TABLE "commercial_agent_dispatch_lines" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "dispatchId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "itemName" TEXT NOT NULL,
  "sku" TEXT NOT NULL,
  "unitLabel" TEXT NOT NULL,
  "quantity" DECIMAL(12, 3) NOT NULL,
  "remainingQuantity" DECIMAL(12, 3) NOT NULL,
  "unitPrice" DECIMAL(14, 2) NOT NULL,
  CONSTRAINT "commercial_agent_dispatch_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "commercial_agent_dispatch_lines_organization_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "commercial_agent_dispatch_lines_quantities_check" CHECK ("quantity" > 0 AND "remainingQuantity" BETWEEN 0 AND "quantity" AND "unitPrice" >= 0),
  CONSTRAINT "commercial_agent_dispatch_lines_dispatch_fk" FOREIGN KEY ("organizationId", "dispatchId") REFERENCES "commercial_agent_dispatches" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_dispatch_lines_item_fk" FOREIGN KEY ("itemId") REFERENCES "items" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "commercial_agent_dispatch_lines_dispatch_idx" ON "commercial_agent_dispatch_lines" ("organizationId", "dispatchId");

CREATE TABLE "commercial_agent_settlements" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "posSessionId" TEXT NOT NULL,
  "businessDate" DATE NOT NULL,
  "reference" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  "cashReceiptReference" TEXT,
  "currency" TEXT NOT NULL,
  "declaredCash" DECIMAL(14, 2) NOT NULL,
  "countedCash" DECIMAL(14, 2) NOT NULL,
  "salesTotal" DECIMAL(14, 2) NOT NULL,
  "referenceTotal" DECIMAL(14, 2) NOT NULL,
  "exceptionNote" TEXT,
  "status" "CommercialAgentSettlementStatus" NOT NULL DEFAULT 'SUBMITTED',
  "submittedById" TEXT NOT NULL,
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "stockEventId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "commercial_agent_settlements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "commercial_agent_settlements_organization_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "commercial_agent_settlements_reference_key" UNIQUE ("organizationId", "locationId", "reference"),
  CONSTRAINT "commercial_agent_settlements_request_check" CHECK (btrim("reference") <> '' AND "payloadHash" ~ '^[0-9a-f]{64}$' AND ("cashReceiptReference" IS NULL OR btrim("cashReceiptReference") <> '')),
  CONSTRAINT "commercial_agent_settlements_amounts_check" CHECK ("declaredCash" >= 0 AND "countedCash" >= 0 AND "salesTotal" >= 0 AND "referenceTotal" >= 0 AND btrim("currency") <> ''),
  CONSTRAINT "commercial_agent_settlements_review_check" CHECK (
    ("status" = 'SUBMITTED' AND "reviewedById" IS NULL AND "reviewedAt" IS NULL)
    OR ("status" IN ('APPROVED', 'REJECTED') AND "reviewedById" IS NOT NULL AND "reviewedById" <> "submittedById" AND "reviewedAt" IS NOT NULL)
  ),
  CONSTRAINT "commercial_agent_settlements_agent_fk" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_settlements_site_fk" FOREIGN KEY ("organizationId", "locationId") REFERENCES "locations" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_settlements_pos_session_fk" FOREIGN KEY ("posSessionId") REFERENCES "pos_sessions" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_settlements_submitter_fk" FOREIGN KEY ("organizationId", "submittedById") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_settlements_reviewer_fk" FOREIGN KEY ("organizationId", "reviewedById") REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "commercial_agent_settlements_site_day_status_idx" ON "commercial_agent_settlements" ("organizationId", "locationId", "businessDate", "status");
CREATE INDEX "commercial_agent_settlements_agent_day_idx" ON "commercial_agent_settlements" ("organizationId", "agentId", "businessDate");
CREATE UNIQUE INDEX "commercial_agent_settlements_receipt_key"
  ON "commercial_agent_settlements" ("organizationId", "locationId", "cashReceiptReference")
  WHERE "cashReceiptReference" IS NOT NULL AND "status" <> 'REJECTED';

CREATE TABLE "commercial_agent_settlement_lines" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "settlementId" TEXT NOT NULL,
  "dispatchLineId" TEXT NOT NULL,
  "soldQuantity" DECIMAL(12, 3) NOT NULL,
  "saleableQuantity" DECIMAL(12, 3) NOT NULL,
  "damagedQuantity" DECIMAL(12, 3) NOT NULL,
  "missingQuantity" DECIMAL(12, 3) NOT NULL,
  "lineAmount" DECIMAL(14, 2) NOT NULL,
  CONSTRAINT "commercial_agent_settlement_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "commercial_agent_settlement_lines_source_key" UNIQUE ("settlementId", "dispatchLineId"),
  CONSTRAINT "commercial_agent_settlement_lines_quantities_check" CHECK (
    "soldQuantity" >= 0 AND "saleableQuantity" >= 0 AND "damagedQuantity" >= 0 AND "missingQuantity" >= 0
    AND "soldQuantity" + "saleableQuantity" + "damagedQuantity" + "missingQuantity" > 0
    AND "lineAmount" >= 0 AND ("soldQuantity" > 0 OR "lineAmount" = 0)
  ),
  CONSTRAINT "commercial_agent_settlement_lines_settlement_fk" FOREIGN KEY ("organizationId", "settlementId") REFERENCES "commercial_agent_settlements" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "commercial_agent_settlement_lines_dispatch_fk" FOREIGN KEY ("organizationId", "dispatchLineId") REFERENCES "commercial_agent_dispatch_lines" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX "commercial_agent_settlement_lines_dispatch_idx" ON "commercial_agent_settlement_lines" ("organizationId", "dispatchLineId");

-- These bins carry value while staying outside saleable, selectable stock.
CREATE FUNCTION commercial_agent_protect_internal_location() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM commercial_agents a
    WHERE a."organizationId" = OLD."organizationId"
      AND ((a."custodyLocationId" = OLD."id" AND NEW."type" <> 'VIRTUAL')
        OR (a."quarantineLocationId" = OLD."id" AND NEW."type" <> 'QUARANTINE')
        OR ((a."custodyLocationId" = OLD."id" OR a."quarantineLocationId" = OLD."id")
          AND (NEW."isActive" OR NEW."isDefault" OR NEW."allowNegativeStock" OR NEW."deletedAt" IS NOT NULL)))
  ) THEN
    RAISE EXCEPTION 'A commercial agent stock location must remain an inactive internal location' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER commercial_agent_internal_location_guard
BEFORE UPDATE OF "type", "isActive", "isDefault", "allowNegativeStock", "deletedAt" ON "locations"
FOR EACH ROW EXECUTE FUNCTION commercial_agent_protect_internal_location();

COMMIT;
