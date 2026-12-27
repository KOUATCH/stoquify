-- Quantity-only callers, including older tills, must respect active identity reservations.
CREATE FUNCTION protect_reserved_trade_outflow() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owned_line TEXT; held NUMERIC; posted NUMERIC;
BEGIN
  IF NEW.quantity >= 0 THEN RETURN NEW; END IF;
  PERFORM id FROM inventory_levels WHERE "itemId"=NEW."itemId" AND "locationId"=NEW."locationId" FOR UPDATE;
  IF NOT EXISTS (SELECT FROM delivery_tracked_picks p WHERE p."organizationId"=NEW."organizationId"
    AND p."itemId"=NEW."itemId" AND p."locationId"=NEW."locationId" AND p.state='RESERVED') THEN RETURN NEW; END IF;
  IF NEW.type='SALE' AND NEW."referenceType"='SALES_ORDER' THEN owned_line:=NEW."referenceId"; END IF;

  IF EXISTS (SELECT FROM delivery_tracked_picks p WHERE p."organizationId"=NEW."organizationId"
    AND p."itemId"=NEW."itemId" AND p."locationId"=NEW."locationId" AND p.state='RESERVED'
    AND (NEW."batchNumber" IS NULL OR p."batchNumber" IS NOT DISTINCT FROM NEW."batchNumber")
    AND (NEW."expiryDate" IS NULL OR p."expiryDate"::timestamp IS NOT DISTINCT FROM NEW."expiryDate")
    AND ((NEW."batchNumber" IS NULL AND p."batchNumber" IS NOT NULL)
      OR (NEW."expiryDate" IS NULL AND p."expiryDate" IS NOT NULL)
      OR (p."serialId" IS NOT NULL AND coalesce(cardinality(NEW."serialNumbers"),0) < -NEW.quantity)
      OR (p."serialNumber"=ANY(NEW."serialNumbers") AND p."salesOrderLineId" IS DISTINCT FROM owned_line))) THEN
    RAISE EXCEPTION 'Scan unreserved identities or issue the existing trade reservation' USING ERRCODE='23514';
  END IF;
  -- Test serial ownership independently of caller-supplied lot and expiry.
  IF EXISTS (SELECT FROM delivery_tracked_picks p WHERE p."organizationId"=NEW."organizationId"
    AND p."itemId"=NEW."itemId" AND p."locationId"=NEW."locationId" AND p.state='RESERVED' AND p."serialNumber"=ANY(NEW."serialNumbers")
    AND (p."salesOrderLineId" IS DISTINCT FROM owned_line OR p."batchNumber" IS DISTINCT FROM NEW."batchNumber"
      OR p."expiryDate"::timestamp IS DISTINCT FROM NEW."expiryDate")) THEN
    RAISE EXCEPTION 'Reserved trade serial is held by a different identity or document' USING ERRCODE='23514';
  END IF;
  IF (NEW."batchNumber" IS NOT NULL OR NEW."expiryDate" IS NOT NULL) THEN
    SELECT COALESCE(SUM(p.quantity),0) INTO held FROM delivery_tracked_picks p
      WHERE p."organizationId"=NEW."organizationId" AND p."itemId"=NEW."itemId" AND p."locationId"=NEW."locationId"
        AND p.state='RESERVED' AND p."salesOrderLineId" IS DISTINCT FROM owned_line
        AND p."batchNumber" IS NOT DISTINCT FROM NEW."batchNumber" AND p."expiryDate"::timestamp IS NOT DISTINCT FROM NEW."expiryDate";
    IF held > 0 THEN
      SELECT COALESCE(SUM(m.quantity),0) INTO posted FROM inventory_transactions m
        WHERE m."organizationId"=NEW."organizationId" AND m."itemId"=NEW."itemId" AND m."locationId"=NEW."locationId"
          AND m."batchNumber" IS NOT DISTINCT FROM NEW."batchNumber" AND m."expiryDate" IS NOT DISTINCT FROM NEW."expiryDate";
      IF posted + NEW.quantity < held THEN RAISE EXCEPTION 'This quantity is reserved for another trade delivery' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reserved_trade_stock_outflow BEFORE INSERT ON inventory_transactions
  FOR EACH ROW WHEN (NEW.quantity < 0) EXECUTE FUNCTION protect_reserved_trade_outflow();
