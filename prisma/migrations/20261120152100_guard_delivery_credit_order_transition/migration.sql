BEGIN;

-- Both sides are written by one transaction. Check their final state at commit.
CREATE FUNCTION check_delivery_credit_order_transition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_order sales_orders%ROWTYPE;
  exposure_state TEXT;
BEGIN
  SELECT * INTO current_order FROM sales_orders WHERE id = NEW.id;
  IF current_order.channel <> 'DELIVERY' THEN RETURN NULL; END IF;
  SELECT state INTO exposure_state FROM delivery_credit_exposures
    WHERE "salesOrderId" = current_order.id AND "organizationId" = current_order."organizationId"
      AND "customerId" = current_order."customerId";
  IF (current_order.status = 'CONFIRMED' AND exposure_state IS DISTINCT FROM 'RESERVED')
    OR (current_order.status = 'DELIVERED' AND exposure_state IS DISTINCT FROM 'ISSUED')
    OR (current_order.status = 'COMPLETED' AND exposure_state IS DISTINCT FROM 'CONVERTED')
    OR (current_order.status = 'CANCELLED' AND exposure_state IN ('RESERVED','ISSUED','HELD'))
  THEN
    RAISE EXCEPTION 'Delivery order and credit exposure must advance together' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER delivery_order_credit_transition
AFTER INSERT OR UPDATE OF status ON sales_orders
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.channel = 'DELIVERY')
EXECUTE FUNCTION check_delivery_credit_order_transition();
COMMIT;
