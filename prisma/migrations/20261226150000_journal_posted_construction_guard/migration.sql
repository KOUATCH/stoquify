-- Existing and draft headers have no construction window. A posted parent
-- inserted with nested lines may accept those lines only in its own transaction.
-- Reconcile historical postings against retained receipts before rollout.
BEGIN;
ALTER TABLE journal_entries ADD COLUMN "constructionTransaction" TEXT;

-- Full (epoch-aware) top-level transaction ID survives savepoints. Include
-- the start instant so a logical restore cannot reopen a window on XID reuse.
-- xmin alone would change on a harmless update or a reversal.
CREATE FUNCTION stoquify_journal_construction_transaction() RETURNS text
LANGUAGE sql VOLATILE AS $$
  SELECT pg_catalog.txid_current()::text || '/' ||
    EXTRACT(EPOCH FROM pg_catalog.transaction_timestamp())::text
$$;

CREATE FUNCTION stoquify_guard_journal_construction() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."constructionTransaction" := CASE WHEN NEW.status = 'POSTED'
      THEN stoquify_journal_construction_transaction() ELSE NULL END;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Posted journals require a compensating correction' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."constructionTransaction" IS DISTINCT FROM OLD."constructionTransaction" THEN
    RAISE EXCEPTION 'Journal construction transaction cannot be changed' USING ERRCODE = '23514';
  END IF;
  -- Keep the existing status transition guard. Reversal is the only change
  -- to retained business fields permitted after posting.
  IF OLD.status IN ('POSTED', 'REVERSED') AND (
    (to_jsonb(NEW) - ARRAY['status', 'reversedAt', 'reversedById', 'updatedAt']) IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['status', 'reversedAt', 'reversedById', 'updatedAt'])
    OR (NEW.status = OLD.status AND (NEW."reversedAt", NEW."reversedById")
      IS DISTINCT FROM (OLD."reversedAt", OLD."reversedById"))
  ) THEN
    RAISE EXCEPTION 'Posted journal fields require a compensating correction' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER b_journal_construction BEFORE INSERT OR UPDATE OR DELETE ON journal_entries
FOR EACH ROW EXECUTE FUNCTION stoquify_guard_journal_construction();

CREATE FUNCTION stoquify_guard_journal_line_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE parent RECORD;
BEGIN
  -- Lock and read in one operation. A writer waiting for a draft to post
  -- must check the final status before inserting. Existing tenant, period
  -- and line UPDATE/DELETE guards remain in force.
  SELECT status, "constructionTransaction" INTO parent
    FROM journal_entries WHERE id = NEW."journalEntryId" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Journal line parent is unavailable' USING ERRCODE = '23503';
  END IF;
  IF parent.status = 'REVERSED' OR (parent.status = 'POSTED' AND
      parent."constructionTransaction" IS DISTINCT FROM stoquify_journal_construction_transaction()) THEN
    RAISE EXCEPTION 'Posted journals cannot accept additional lines' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER b_journal_line_insert BEFORE INSERT ON journal_entry_lines
FOR EACH ROW EXECUTE FUNCTION stoquify_guard_journal_line_insert();
COMMIT;
