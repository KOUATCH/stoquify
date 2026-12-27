BEGIN;
CREATE TABLE delivery_shipment_commands (
  id text PRIMARY KEY REFERENCES business_events(id) ON DELETE RESTRICT,
  "organizationId" text NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  "salesOrderId" text NOT NULL REFERENCES sales_orders(id) ON DELETE RESTRICT,
  "actorId" text NOT NULL REFERENCES users(id) ON DELETE RESTRICT, "commandId" text NOT NULL,
  operation text NOT NULL CHECK(operation IN ('DISPATCH','PROOF','RESTOCK','CANCEL')),
  "inputHash" text NOT NULL CHECK("inputHash" ~ '^[0-9a-f]{64}$'),
  "resultId" text NOT NULL, "recordedAt" timestamptz NOT NULL DEFAULT current_timestamp,
  UNIQUE("organizationId","commandId")
);
CREATE TABLE delivery_shipments (
  id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES organizations(id),
  "salesOrderId" text NOT NULL REFERENCES sales_orders(id), "locationId" text NOT NULL REFERENCES locations(id),
  "goodsIssueId" text NOT NULL UNIQUE REFERENCES delivery_goods_issues(id) DEFERRABLE INITIALLY DEFERRED,
  "eventId" text NOT NULL UNIQUE REFERENCES delivery_shipment_commands(id),
  UNIQUE("organizationId","salesOrderId",id)
);
CREATE INDEX delivery_shipments_order_idx ON delivery_shipments("organizationId","salesOrderId");
CREATE TABLE delivery_shipment_lines (
  id text PRIMARY KEY, "shipmentId" text NOT NULL REFERENCES delivery_shipments(id),
  "goodsIssueLineId" text NOT NULL REFERENCES delivery_goods_issue_lines(id),
  "salesOrderLineId" text NOT NULL REFERENCES sales_order_lines(id), "itemId" text NOT NULL REFERENCES items(id),
  "inventoryTransactionId" text NOT NULL UNIQUE REFERENCES inventory_transactions(id),
  "trackedPickId" text UNIQUE REFERENCES delivery_tracked_picks(id),
  "replacementForLineId" text REFERENCES delivery_shipment_lines(id), quantity numeric(12,3) NOT NULL CHECK(quantity>0),
  cost numeric(14,2) NOT NULL CHECK(cost>=0), UNIQUE("shipmentId",id)
);
CREATE INDEX delivery_shipment_lines_shipment_idx ON delivery_shipment_lines("shipmentId","salesOrderLineId");
CREATE INDEX delivery_shipment_lines_replace_idx ON delivery_shipment_lines("replacementForLineId");
CREATE TABLE delivery_shipment_proofs (
  id text PRIMARY KEY, "shipmentId" text NOT NULL UNIQUE REFERENCES delivery_shipments(id),
  "eventId" text NOT NULL UNIQUE REFERENCES delivery_shipment_commands(id),
  "recipientName" text NOT NULL CHECK(length(btrim("recipientName")) BETWEEN 3 AND 160),
  "proofReference" text NOT NULL CHECK(length(btrim("proofReference")) BETWEEN 3 AND 160), UNIQUE(id,"shipmentId")
);
CREATE TABLE delivery_shipment_proof_lines (
  "shipmentLineId" text PRIMARY KEY, "proofId" text NOT NULL, "shipmentId" text NOT NULL,
  "acceptedQuantity" numeric(12,3) NOT NULL CHECK("acceptedQuantity">=0),
  "refusedQuantity" numeric(12,3) NOT NULL CHECK("refusedQuantity">=0),
  "acceptedCost" numeric(14,2) NOT NULL CHECK("acceptedCost">=0),
  "refusedCost" numeric(14,2) NOT NULL CHECK("refusedCost">=0),
  "refusalReason" text,
  CHECK(("refusedQuantity"=0 AND "refusalReason" IS NULL) OR ("refusedQuantity">0 AND "refusalReason" IS NOT NULL AND length(btrim("refusalReason")) BETWEEN 3 AND 160)),
  FOREIGN KEY("proofId","shipmentId") REFERENCES delivery_shipment_proofs(id,"shipmentId"),
  FOREIGN KEY("shipmentId","shipmentLineId") REFERENCES delivery_shipment_lines("shipmentId",id)
);
CREATE INDEX delivery_shipment_proof_lines_proof_idx ON delivery_shipment_proof_lines("proofId");
CREATE TABLE delivery_shipment_returns (
  id text PRIMARY KEY, "shipmentLineId" text NOT NULL REFERENCES delivery_shipment_proof_lines("shipmentLineId"),
  "eventId" text NOT NULL UNIQUE REFERENCES delivery_shipment_commands(id), quantity numeric(12,3) NOT NULL CHECK(quantity>0),
  cost numeric(14,2) NOT NULL CHECK(cost>=0), "inspectionReference" text NOT NULL CHECK(length(btrim("inspectionReference")) BETWEEN 3 AND 160),
  "inventoryTransactionId" text NOT NULL UNIQUE REFERENCES inventory_transactions(id), "journalEntryId" text REFERENCES journal_entries(id),
  CHECK(cost=0 OR "journalEntryId" IS NOT NULL)
);
CREATE INDEX delivery_shipment_returns_line_idx ON delivery_shipment_returns("shipmentLineId");
CREATE TABLE delivery_shipment_cancellations (
  id text PRIMARY KEY, "eventId" text NOT NULL REFERENCES delivery_shipment_commands(id),
  "salesOrderLineId" text NOT NULL REFERENCES sales_order_lines(id), "replacementForLineId" text REFERENCES delivery_shipment_proof_lines("shipmentLineId"),
  quantity numeric(12,3) NOT NULL CHECK(quantity>0), reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 160)
);
CREATE INDEX delivery_shipment_cancels_line_idx ON delivery_shipment_cancellations("salesOrderLineId","replacementForLineId");

CREATE FUNCTION retain_delivery_shipment_history() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Retain shipment custody history' USING ERRCODE='23514'; END $$;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['delivery_shipment_commands','delivery_shipments','delivery_shipment_lines','delivery_shipment_proofs',
    'delivery_shipment_proof_lines','delivery_shipment_returns','delivery_shipment_cancellations'] LOOP
    EXECUTE format('CREATE TRIGGER shipment_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION retain_delivery_shipment_history()',t);
  END LOOP;
END $$;

CREATE FUNCTION check_delivery_shipment_mode() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId"
    AND channel='DELIVERY' AND "locationId"=NEW."locationId" AND "deletedAt" IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Delivery order or location mismatch' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='delivery_shipments' THEN
    IF EXISTS(SELECT FROM delivery_goods_issues gi WHERE gi."salesOrderId"=NEW."salesOrderId" AND
      NOT EXISTS(SELECT FROM delivery_shipments s WHERE s."goodsIssueId"=gi.id)) THEN
      RAISE EXCEPTION 'A whole-order issue already exists' USING ERRCODE='23514'; END IF;
    INSERT INTO delivery_invoice_order_modes ("organizationId","salesOrderId","wholeOrder")
      VALUES(NEW."organizationId",NEW."salesOrderId",false) ON CONFLICT("salesOrderId") DO NOTHING;
    IF NOT EXISTS(SELECT FROM delivery_invoice_order_modes m WHERE m."salesOrderId"=NEW."salesOrderId"
      AND m."organizationId"=NEW."organizationId" AND NOT m."wholeOrder") THEN
      RAISE EXCEPTION 'A whole-order invoice is already associated with this order' USING ERRCODE='23514'; END IF;
  ELSIF EXISTS(SELECT FROM delivery_shipments WHERE "salesOrderId"=NEW."salesOrderId") AND
    NOT EXISTS(SELECT FROM delivery_shipments s WHERE s."goodsIssueId"=NEW.id AND s."salesOrderId"=NEW."salesOrderId"
      AND s."organizationId"=NEW."organizationId" AND s."locationId"=NEW."locationId" AND NEW.kind='ISSUE'
      AND NEW."reversalOfGoodsIssueId" IS NULL) THEN
    RAISE EXCEPTION 'Use the shipment custody workflow for this split order' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_shipment_mode BEFORE INSERT ON delivery_shipments FOR EACH ROW EXECUTE FUNCTION check_delivery_shipment_mode();
CREATE TRIGGER delivery_issue_shipment_mode BEFORE INSERT ON delivery_goods_issues FOR EACH ROW EXECUTE FUNCTION check_delivery_shipment_mode();

CREATE FUNCTION check_delivery_proof_line() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM delivery_shipment_lines l WHERE l.id=NEW."shipmentLineId"
    AND l.quantity=NEW."acceptedQuantity"+NEW."refusedQuantity" AND l.cost=NEW."acceptedCost"+NEW."refusedCost"
    AND NEW."acceptedCost"=round(l.cost*NEW."acceptedQuantity"/l.quantity,2)) THEN
    RAISE EXCEPTION 'Proof must account for all issued quantity and value' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_proof_line_conservation BEFORE INSERT ON delivery_shipment_proof_lines FOR EACH ROW EXECUTE FUNCTION check_delivery_proof_line();
COMMIT;
