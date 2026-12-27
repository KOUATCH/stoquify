CREATE UNIQUE INDEX delivery_res_line_pick_scope_key ON delivery_reservation_lines
  ("organizationId","itemId","locationId","salesOrderLineId",id);
CREATE UNIQUE INDEX delivery_bill_line_pick_scope_key ON delivery_billing_lines
  ("organizationId","itemId","salesOrderLineId",id);

CREATE TABLE delivery_tracked_picks (
  id TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "itemId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "salesOrderLineId" TEXT NOT NULL,
  "reservationLineId" TEXT NOT NULL,
  "serialId" TEXT, "serialNumber" TEXT, "batchNumber" TEXT, "expiryDate" DATE,
  quantity DECIMAL(12,3) NOT NULL,
  state TEXT NOT NULL DEFAULT 'RESERVED',
  "issueMovementId" TEXT, "issuedValue" DECIMAL(14,2), "billingLineId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT delivery_pick_identity CHECK (quantity > 0 AND ("serialId" IS NULL) = ("serialNumber" IS NULL)
    AND ("serialId" IS NOT NULL OR "batchNumber" IS NOT NULL OR "expiryDate" IS NOT NULL)
    AND ("serialId" IS NULL OR quantity = 1)),
  CONSTRAINT delivery_pick_state CHECK (
    (state IN ('RESERVED','RELEASED') AND "issueMovementId" IS NULL AND "issuedValue" IS NULL AND "billingLineId" IS NULL)
    OR (state = 'ISSUED' AND "issueMovementId" IS NOT NULL AND "issuedValue" IS NOT NULL AND "issuedValue" >= 0)),
  CONSTRAINT delivery_pick_reservation_fkey FOREIGN KEY ("organizationId","itemId","locationId","salesOrderLineId","reservationLineId")
    REFERENCES delivery_reservation_lines ("organizationId","itemId","locationId","salesOrderLineId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_pick_serial_fkey FOREIGN KEY ("organizationId","itemId","serialId")
    REFERENCES serial_numbers ("organizationId","itemId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_pick_movement_fkey FOREIGN KEY ("organizationId","itemId","issueMovementId")
    REFERENCES inventory_transactions ("organizationId","itemId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT delivery_pick_billing_fkey FOREIGN KEY ("organizationId","itemId","salesOrderLineId","billingLineId")
    REFERENCES delivery_billing_lines ("organizationId","itemId","salesOrderLineId",id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX delivery_pick_active_serial_key ON delivery_tracked_picks ("serialId") WHERE state = 'RESERVED';
CREATE UNIQUE INDEX delivery_pick_issue_movement_key ON delivery_tracked_picks ("issueMovementId") WHERE state = 'ISSUED';
CREATE INDEX "delivery_tracked_picks_reservationLineId_idx" ON delivery_tracked_picks ("reservationLineId");
CREATE INDEX delivery_pick_site_state_idx ON delivery_tracked_picks ("organizationId","itemId","locationId",state);

CREATE FUNCTION protect_delivery_tracked_pick() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Retain trade pick history'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.state = 'RESERVED' THEN RETURN NEW; END IF;
  ELSIF (to_jsonb(NEW) - ARRAY['state','issueMovementId','issuedValue','billingLineId'])
        = (to_jsonb(OLD) - ARRAY['state','issueMovementId','issuedValue','billingLineId']) THEN
    IF OLD.state = 'RESERVED' AND NEW.state = 'RELEASED' THEN RETURN NEW; END IF;
    IF OLD.state = 'RESERVED' AND NEW.state = 'ISSUED' AND NEW."billingLineId" IS NULL AND EXISTS (
      SELECT 1 FROM inventory_transactions m WHERE m.id = NEW."issueMovementId"
        AND m."organizationId" = NEW."organizationId" AND m."itemId" = NEW."itemId" AND m."locationId" = NEW."locationId"
        AND m.type = 'SALE' AND m."referenceType" = 'SALES_ORDER' AND m."referenceId" = NEW."salesOrderLineId"
        AND m.quantity = -NEW.quantity AND m."totalCost" = NEW."issuedValue"
        AND m."batchNumber" IS NOT DISTINCT FROM NEW."batchNumber" AND m."expiryDate" IS NOT DISTINCT FROM NEW."expiryDate"::timestamp
        AND m."serialNumbers" = CASE WHEN NEW."serialNumber" IS NULL THEN ARRAY[]::text[] ELSE ARRAY[NEW."serialNumber"] END
    ) THEN RETURN NEW; END IF;
    IF OLD.state = 'ISSUED' AND OLD."billingLineId" IS NULL AND NEW."billingLineId" IS NOT NULL
      AND (to_jsonb(NEW) - 'billingLineId') = (to_jsonb(OLD) - 'billingLineId') THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Invalid transition on retained trade pick';
END $$;
CREATE TRIGGER delivery_tracked_pick_history BEFORE INSERT OR UPDATE OR DELETE ON delivery_tracked_picks
  FOR EACH ROW EXECUTE FUNCTION protect_delivery_tracked_pick();
