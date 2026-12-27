BEGIN;

-- Historical issues retain their original stock-unit label. Never reconstruct old conversion factors from today's catalogue.
ALTER TABLE commercial_agent_dispatches ADD COLUMN currency TEXT;
ALTER TABLE commercial_agent_dispatch_lines
  ADD COLUMN "stockUnitId" TEXT,
  ADD COLUMN "baseUnit" TEXT,
  ADD COLUMN "conversionRate" DECIMAL(18,6),
  ADD CONSTRAINT agent_conversion_positive CHECK ("conversionRate" IS NULL OR ("conversionRate" > 0 AND "baseUnit" IS NOT NULL));

-- Once the stock event is bound, neither the original receipt nor its evidence may be rewritten.
CREATE FUNCTION commercial_agent_retain_issue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."stockEventId" IS NULL AND NEW."stockEventId" IS NOT NULL
      AND (to_jsonb(OLD) - 'stockEventId') = (to_jsonb(NEW) - 'stockEventId') THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Retained commercial agent dispatch cannot be changed' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER agent_issue_retain BEFORE UPDATE OR DELETE ON commercial_agent_dispatches
  FOR EACH ROW EXECUTE FUNCTION commercial_agent_retain_issue();

COMMIT;
