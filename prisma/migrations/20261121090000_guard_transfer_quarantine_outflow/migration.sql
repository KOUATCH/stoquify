BEGIN;

-- Older stock writers may allow overselling. A physically held unit cannot cover
-- an issue or reservation that would deepen a sellable stock deficit at this site.
CREATE FUNCTION guard_quarantined_stock_outflow() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD."quantityQuarantined" > 0 OR NEW."quantityQuarantined" > 0)
     AND ((NEW."quantityAvailable" < 0 AND NEW."quantityAvailable" < OLD."quantityAvailable")
       OR (NEW."quantityOnHand" < 0 AND NEW."quantityOnHand" < OLD."quantityOnHand")) THEN
    RAISE EXCEPTION 'Quarantined units cannot cover a stock issue or reservation'
      USING ERRCODE = '23514', CONSTRAINT = 'quarantined_stock_outflow';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_level_guard_quarantined_outflow
BEFORE UPDATE OF "quantityAvailable", "quantityOnHand" ON inventory_levels
FOR EACH ROW EXECUTE FUNCTION guard_quarantined_stock_outflow();

COMMIT;
