BEGIN;
CREATE TABLE delivery_shipment_pick_splits (
  "originalPickId" text PRIMARY KEY REFERENCES delivery_tracked_picks(id),
  "selectedPickId" text NOT NULL UNIQUE REFERENCES delivery_tracked_picks(id),
  "remainingPickId" text NOT NULL UNIQUE REFERENCES delivery_tracked_picks(id),
  "eventId" text NOT NULL REFERENCES delivery_shipment_commands(id),
  CHECK("originalPickId"<>"selectedPickId" AND "originalPickId"<>"remainingPickId" AND "selectedPickId"<>"remainingPickId")
);
CREATE TRIGGER shipment_pick_split_history BEFORE UPDATE OR DELETE ON delivery_shipment_pick_splits
  FOR EACH ROW EXECUTE FUNCTION retain_delivery_shipment_history();
CREATE FUNCTION check_delivery_pick_split() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS(SELECT FROM delivery_tracked_picks a JOIN delivery_tracked_picks b ON b.id=NEW."selectedPickId"
    JOIN delivery_tracked_picks c ON c.id=NEW."remainingPickId"
    JOIN delivery_shipment_commands e ON e.id=NEW."eventId" AND e."organizationId"=a."organizationId"
    JOIN delivery_reservation_lines rl ON rl.id=a."reservationLineId" JOIN delivery_reservations r ON r.id=rl."reservationId" AND r."salesOrderId"=e."salesOrderId"
    WHERE a.id=NEW."originalPickId" AND a.state='RELEASED' AND b.state='RESERVED' AND c.state='RESERVED'
      AND a."serialId" IS NULL AND b."serialId" IS NULL AND c."serialId" IS NULL AND a.quantity=b.quantity+c.quantity
      AND a."reservationLineId"=b."reservationLineId" AND a."reservationLineId"=c."reservationLineId"
      AND (a."batchNumber",a."expiryDate") IS NOT DISTINCT FROM (b."batchNumber",b."expiryDate")
      AND (a."batchNumber",a."expiryDate") IS NOT DISTINCT FROM (c."batchNumber",c."expiryDate")) THEN
    RAISE EXCEPTION 'Split picks must conserve the reserved lot and quantity' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER exact_reserved_pick_split BEFORE INSERT ON delivery_shipment_pick_splits FOR EACH ROW EXECUTE FUNCTION check_delivery_pick_split();
COMMIT;
