BEGIN;

-- A revision is eligible only when the native deferred publisher has checked the
-- original stock/journal and accepted this particular captured change.
CREATE TABLE delivery_return_close_revision_links (
  "organizationId" text NOT NULL, revision bigint NOT NULL,
  "changeId" bigint NOT NULL UNIQUE REFERENCES delivery_return_close_changes(id),
  PRIMARY KEY ("organizationId",revision),
  FOREIGN KEY ("organizationId",revision) REFERENCES close_source_changes("organizationId",revision)
);
CREATE TRIGGER immutable_revision_link BEFORE UPDATE OR DELETE ON delivery_return_close_revision_links
  FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();

CREATE FUNCTION qualify_return_close_revision_link() RETURNS trigger LANGUAGE plpgsql AS $link$
BEGIN
  IF NOT EXISTS (
    SELECT FROM delivery_return_close_changes c
    JOIN delivery_return_close_scopes s ON s.id=c."scopeId" AND s."organizationId"=NEW."organizationId"
      AND s."transactionId"=pg_current_xact_id()::text
    JOIN delivery_return_close_publications published ON published."scopeId"=s.id
    JOIN close_source_changes h ON h."organizationId"=s."organizationId" AND h.revision=NEW.revision
      AND h."sourceTable"=c."sourceTable" AND h."sourceId" IS NOT DISTINCT FROM c."sourceId" AND h.operation=c.operation
      AND h.xmin=pg_current_xact_id()::xid
    WHERE c.id=NEW."changeId"
  ) THEN RAISE EXCEPTION 'An original published return change is required for this close revision' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $link$;
CREATE TRIGGER qualify_revision_link BEFORE INSERT ON delivery_return_close_revision_links
  FOR EACH ROW EXECUTE FUNCTION qualify_return_close_revision_link();

ALTER FUNCTION advance_dated_return_close_revision(text,text,text,text,timestamp)
  RENAME TO publish_dated_return_close_revision;
CREATE FUNCTION advance_dated_return_close_revision(org text,tab text,source_id text,op text,from_at timestamp)
RETURNS void LANGUAGE plpgsql AS $link$
DECLARE change_id bigint; next_revision bigint;
BEGIN
  SELECT c.id INTO STRICT change_id FROM delivery_return_close_changes c
    JOIN delivery_return_close_scopes s ON s.id=c."scopeId" AND s."organizationId"=org
      AND s."transactionId"=pg_current_xact_id()::text AND s."effectiveAt"=from_at
    JOIN delivery_return_close_publications published ON published."scopeId"=s.id
    WHERE c."sourceTable"=tab AND c."sourceId" IS NOT DISTINCT FROM source_id AND c.operation=op;
  PERFORM publish_dated_return_close_revision(org,tab,source_id,op,from_at);
  SELECT revision INTO STRICT next_revision FROM close_source_revisions WHERE "organizationId"=org;
  INSERT INTO delivery_return_close_revision_links ("organizationId",revision,"changeId") VALUES (org,next_revision,change_id);
END $link$;
COMMIT;
