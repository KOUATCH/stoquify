BEGIN;

-- Each approved calendar belongs to one paying account. Existing accounts start without one.
CREATE TABLE supplier_bank_debit_calendars (
  id TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  "policyReference" TEXT NOT NULL CHECK (length(trim("policyReference")) > 0),
  "timeZone" TEXT NOT NULL,
  "effectiveFrom" DATE NOT NULL,
  "effectiveThrough" DATE NOT NULL,
  "calendarThrough" DATE NOT NULL,
  "bankDays" DATE[] NOT NULL,
  "cutoffMinute" INTEGER NOT NULL CHECK ("cutoffMinute" BETWEEN 0 AND 1440),
  "maximumBusinessDays" INTEGER NOT NULL CHECK ("maximumBusinessDays" >= 0),
  "preparedById" TEXT NOT NULL,
  "approvedById" TEXT NOT NULL,
  "approvedAt" TIMESTAMPTZ(3) NOT NULL,
  CHECK ("effectiveFrom" <= "effectiveThrough" AND "effectiveThrough" <= "calendarThrough"),
  CHECK (cardinality("bankDays") > 0 AND array_position("bankDays",NULL) IS NULL),
  CHECK ("preparedById" <> "approvedById"),
  CONSTRAINT supplier_bank_calendar_provider_fk FOREIGN KEY ("organizationId","providerAccountId") REFERENCES provider_accounts("organizationId",id) ON DELETE RESTRICT,
  CONSTRAINT supplier_bank_calendar_preparer_fk FOREIGN KEY ("organizationId","preparedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT,
  CONSTRAINT supplier_bank_calendar_approver_fk FOREIGN KEY ("organizationId","approvedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT
);
CREATE INDEX supplier_bank_debit_calendar_lookup ON supplier_bank_debit_calendars
  ("organizationId","providerAccountId",currency,"effectiveFrom","effectiveThrough");

CREATE FUNCTION guard_supplier_bank_debit_calendar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Approved bank calendars are immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name=NEW."timeZone") OR EXISTS (
    SELECT 1 FROM unnest(NEW."bankDays") AS d(day)
    GROUP BY day HAVING day < NEW."effectiveFrom" OR day > NEW."calendarThrough" OR count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Invalid bank calendar dates or time zone' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER supplier_bank_debit_calendar_guard BEFORE INSERT OR UPDATE OR DELETE ON supplier_bank_debit_calendars
  FOR EACH ROW EXECUTE FUNCTION guard_supplier_bank_debit_calendar();

COMMIT;
