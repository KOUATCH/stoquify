BEGIN;
CREATE TABLE collections_followup_revisions (
  "id" text PRIMARY KEY, "caseId" text NOT NULL, "organizationId" text NOT NULL,
  "customerId" text NOT NULL, "documentId" text NOT NULL, revision integer NOT NULL CHECK (revision>0),
  "actorId" text NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  "ownerId" text NOT NULL REFERENCES users(id) ON DELETE RESTRICT, "nextContactDate" date NOT NULL,
  "responseId" text REFERENCES customer_statement_recipient_actions(id) ON DELETE RESTRICT,
  note text NOT NULL CHECK (length(btrim(note)) BETWEEN 3 AND 1000),
  "requestId" text NOT NULL, "payloadHash" text NOT NULL, "eventId" text NOT NULL UNIQUE REFERENCES business_events(id),
  "recordedAt" timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  UNIQUE ("organizationId","requestId"), UNIQUE ("organizationId","documentId",revision),
  UNIQUE ("caseId",revision),
  FOREIGN KEY ("organizationId","documentId") REFERENCES customer_receivable_documents("organizationId",id) ON DELETE RESTRICT
);
CREATE INDEX collections_followup_queue_idx ON collections_followup_revisions("organizationId","documentId",revision DESC);
CREATE FUNCTION guard_collections_followup_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev collections_followup_revisions%ROWTYPE;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Collections follow-up history is immutable' USING ERRCODE='23514'; END IF;
  PERFORM id FROM customer_receivable_documents d WHERE d.id=NEW."documentId" AND d."organizationId"=NEW."organizationId" AND d."customerId"=NEW."customerId" FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT FROM users a JOIN users o ON o."organizationId"=a."organizationId" WHERE a.id=NEW."actorId" AND o.id=NEW."ownerId" AND a."organizationId"=NEW."organizationId")
     OR NOT EXISTS(SELECT FROM business_events e WHERE e.id=NEW."eventId" AND e."organizationId"=NEW."organizationId" AND e."actorId"=NEW."actorId" AND e."sourceId"=NEW."documentId" AND e."eventType"='collections.followup.saved') THEN
    RAISE EXCEPTION 'Collections assignment requires the original customer, invoice, tenant and actor evidence' USING ERRCODE='23514';
  END IF;
  IF NEW."responseId" IS NOT NULL AND NOT EXISTS (
    SELECT FROM customer_statement_recipient_actions a JOIN customer_statement_snapshots s ON s.id=a."statementSnapshotId" AND s."organizationId"=a."organizationId"
    JOIN customer_receivable_documents d ON d.id=a."customerReceivableDocumentId" AND d."organizationId"=s."organizationId" AND d."customerId"=s."customerId" AND d.currency=s.currency
    WHERE a.id=NEW."responseId" AND d.id=NEW."documentId" AND s."customerId"=NEW."customerId" AND s."organizationId"=NEW."organizationId"
  ) THEN RAISE EXCEPTION 'A linked statement response must explicitly identify this same customer and invoice' USING ERRCODE='23514'; END IF;
  SELECT * INTO prev FROM collections_followup_revisions WHERE "organizationId"=NEW."organizationId" AND "documentId"=NEW."documentId" ORDER BY revision DESC LIMIT 1;
  IF NEW.revision<>coalesce(prev.revision,0)+1 OR (prev.id IS NOT NULL AND prev."caseId"<>NEW."caseId") THEN
    RAISE EXCEPTION 'Collections assignment revision is stale' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER collections_followup_append_only BEFORE INSERT OR UPDATE OR DELETE ON collections_followup_revisions FOR EACH ROW EXECUTE FUNCTION guard_collections_followup_revision();
COMMIT;
