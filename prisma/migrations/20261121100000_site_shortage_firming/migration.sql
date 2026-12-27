BEGIN;

CREATE TABLE site_shortage_decisions (
  id TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL CHECK (length("requestHash")=64),
  "reviewRevision" TEXT NOT NULL CHECK (length("reviewRevision")=64),
  review JSONB NOT NULL,
  generation INTEGER NOT NULL CHECK (generation>0),
  "previousDecisionId" TEXT,
  kind TEXT NOT NULL,
  "purchaseOrderId" TEXT UNIQUE,
  "stockTransferId" TEXT UNIQUE,
  "documentNumber" TEXT NOT NULL,
  quantity DECIMAL(12,3) NOT NULL CHECK (quantity>0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
  CONSTRAINT site_shortage_decision_request_key UNIQUE ("organizationId","requestId"),
  CONSTRAINT site_shortage_decision_generation_key UNIQUE ("organizationId","itemId","locationId",generation),
  CONSTRAINT site_shortage_decision_target_check CHECK (
    (kind='PURCHASE_ORDER' AND "purchaseOrderId" IS NOT NULL AND "stockTransferId" IS NULL) OR
    (kind='TRANSFER' AND "purchaseOrderId" IS NULL AND "stockTransferId" IS NOT NULL)),
  CONSTRAINT site_shortage_decision_predecessor_check CHECK ((generation=1)=("previousDecisionId" IS NULL)),
  CONSTRAINT site_shortage_decision_level_fk FOREIGN KEY ("itemId","locationId") REFERENCES inventory_levels("itemId","locationId") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT site_shortage_decision_site_fk FOREIGN KEY ("organizationId","locationId") REFERENCES locations("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT site_shortage_decision_actor_fk FOREIGN KEY ("organizationId","actorId") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT site_shortage_decision_po_fk FOREIGN KEY ("organizationId","purchaseOrderId") REFERENCES purchase_orders("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT site_shortage_decision_transfer_fk FOREIGN KEY ("organizationId","stockTransferId") REFERENCES stock_transfers("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT site_shortage_decision_previous_fk FOREIGN KEY ("previousDecisionId") REFERENCES site_shortage_decisions(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE FUNCTION verify_site_shortage_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'A shortage decision is retained evidence' USING ERRCODE='23514';
  END IF;
  IF NEW.generation>1 AND NOT EXISTS (
    SELECT 1 FROM site_shortage_decisions p WHERE p.id=NEW."previousDecisionId" AND p."organizationId"=NEW."organizationId"
      AND p."itemId"=NEW."itemId" AND p."locationId"=NEW."locationId" AND p.generation=NEW.generation-1
  ) THEN RAISE EXCEPTION 'Invalid shortage predecessor' USING ERRCODE='23514'; END IF;
  -- A competing channel cannot replace a native draft which still covers this site and item.
  IF EXISTS (
    SELECT 1 FROM site_shortage_decisions d JOIN purchase_orders p ON p.id=d."purchaseOrderId"
    WHERE d.id=NEW."previousDecisionId" AND p."deletedAt" IS NULL AND p.status IN ('DRAFT','SUBMITTED')
      AND p."locationId"=d."locationId" AND EXISTS (SELECT 1 FROM purchase_order_lines l
        WHERE l."purchaseOrderId"=p.id AND l."itemId"=d."itemId" AND l."orderedQuantity">0)
    UNION ALL
    SELECT 1 FROM site_shortage_decisions d JOIN stock_transfers t ON t.id=d."stockTransferId"
    WHERE d.id=NEW."previousDecisionId" AND t."deletedAt" IS NULL AND t.status IN ('DRAFT','SUBMITTED','APPROVED')
      AND t."toLocationId"=d."locationId" AND EXISTS (SELECT 1 FROM stock_transfer_lines l
        WHERE l."transferId"=t.id AND l."itemId"=d."itemId" AND l."requestedQuantity">0)
  ) THEN RAISE EXCEPTION 'A shortage draft is still pending' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (SELECT 1 FROM items i WHERE i.id=NEW."itemId" AND i."organizationId"=NEW."organizationId") OR
     NEW.kind='PURCHASE_ORDER' AND NOT EXISTS (
       SELECT 1 FROM purchase_orders p JOIN purchase_order_lines l ON l."purchaseOrderId"=p.id
       WHERE p.id=NEW."purchaseOrderId" AND p."organizationId"=NEW."organizationId" AND p."locationId"=NEW."locationId"
         AND p.status='DRAFT' AND p."createdById"=NEW."actorId" AND p."orderNumber"=NEW."documentNumber"
         AND l."itemId"=NEW."itemId" AND l."orderedQuantity"=NEW.quantity) OR
     NEW.kind='TRANSFER' AND NOT EXISTS (
       SELECT 1 FROM stock_transfers t JOIN stock_transfer_lines l ON l."transferId"=t.id
       WHERE t.id=NEW."stockTransferId" AND t."organizationId"=NEW."organizationId" AND t."toLocationId"=NEW."locationId"
         AND t.status='DRAFT' AND t."createdById"=NEW."actorId" AND t."transferNumber"=NEW."documentNumber"
         AND l."itemId"=NEW."itemId" AND l."requestedQuantity"=NEW.quantity)
  THEN RAISE EXCEPTION 'Shortage decision lacks a matching authorized draft' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER site_shortage_decision_guard BEFORE INSERT OR UPDATE OR DELETE ON site_shortage_decisions
FOR EACH ROW EXECUTE FUNCTION verify_site_shortage_decision();

COMMIT;
