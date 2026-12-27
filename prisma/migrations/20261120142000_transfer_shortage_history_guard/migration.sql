-- Event rows have no case status column. Reject changes to their evidence before reading case fields.
CREATE OR REPLACE FUNCTION preserve_transfer_shortage_evidence() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_TABLE_NAME = 'stock_transfer_shortage_events' THEN
    RAISE EXCEPTION 'Posted transfer loss evidence is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('WRITTEN_OFF','DISMISSED') THEN
    RAISE EXCEPTION 'Posted transfer loss evidence is immutable' USING ERRCODE = '23514';
  END IF;
  IF (NEW.id, NEW."organizationId", NEW."itemId", NEW."allocationId", NEW."reportedById", NEW.quantity, NEW."createdAt")
     IS DISTINCT FROM (OLD.id, OLD."organizationId", OLD."itemId", OLD."allocationId", OLD."reportedById", OLD.quantity, OLD."createdAt")
     OR NEW.status = 'REPORTED' OR (NEW.status = 'WRITTEN_OFF' AND OLD.status <> 'CONFIRMED') THEN
    RAISE EXCEPTION 'Invalid transfer shortage transition' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'WRITTEN_OFF' AND (
    NOT EXISTS (SELECT 1 FROM stock_adjustments WHERE id = NEW."adjustmentId" AND "organizationId" = NEW."organizationId" AND status = 'COMPLETED' AND type = 'WRITE_OFF')
    OR (NEW."journalEntryId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW."journalEntryId" AND "organizationId" = NEW."organizationId" AND status = 'POSTED' AND "sourceId" = NEW."adjustmentId"))
  ) THEN
    RAISE EXCEPTION 'Write-off evidence must match the tenant adjustment and posting' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
