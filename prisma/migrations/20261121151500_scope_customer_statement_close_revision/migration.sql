BEGIN;

-- A statement event is inserted before its immutable snapshot exists. Qualify
-- only the native RECORDED -> APPLIED operation at the end of that transaction.
CREATE FUNCTION is_new_customer_statement_event(e business_events)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(e."eventType"='customer.statement.snapshot.created'
    AND e."eventSource"='INTERNAL' AND e."sourceType"='CUSTOMER_STATEMENT_SNAPSHOT'
    AND e."schemaVersion"=1 AND e.status='RECORDED' AND e."processedAt" IS NULL
    AND e."postingBatchId" IS NULL AND e."failedAt" IS NULL AND e."failureCode" IS NULL
    AND e."failureMessage" IS NULL AND e."sourceId" IS NOT NULL AND e."documentHash" IS NOT NULL, false)
$$;
CREATE FUNCTION is_new_customer_statement_apply(previous business_events, applied business_events, created_here boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT created_here AND is_new_customer_statement_event(previous)
    AND applied.status='APPLIED' AND applied."processedAt" IS NOT NULL
    AND (to_jsonb(previous)-ARRAY['status','processedAt','updatedAt'])
      = (to_jsonb(applied)-ARRAY['status','processedAt','updatedAt'])
$$;

CREATE FUNCTION verify_customer_statement_close_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize classification against certification/period writers on the same
  -- tenant revision. Reports never certify a close or alter signed evidence.
  INSERT INTO close_source_revisions ("organizationId",revision,"updatedAt")
    VALUES (NEW."organizationId",0,clock_timestamp()) ON CONFLICT ("organizationId") DO NOTHING;
  PERFORM revision FROM close_source_revisions WHERE "organizationId"=NEW."organizationId" FOR UPDATE;

  IF EXISTS (
    SELECT FROM business_events e
    JOIN customer_statement_snapshots s ON s."organizationId"=e."organizationId"
      AND s."statementNumber"=e."sourceId" AND s."businessEventId"=e.id
      AND s."contentHash"=e."documentHash" AND s."generatedById"=e."actorId" AND s."generatedAt"=e."occurredAt"
    WHERE e.id=NEW.id AND e."organizationId"=NEW."organizationId" AND e.status='APPLIED'
      AND e.xmin=pg_current_xact_id()::xid AND s.xmin=pg_current_xact_id()::xid
      AND e."idempotencyKey"='customer-statement:'||s."statementNumber"||':version:'||s.version
      AND e.payload=jsonb_build_object(
        'customerId',s."customerId",'statementNumber',s."statementNumber",'version',s.version,
        'periodStart',to_char(s."periodStart",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'periodEnd',to_char(s."periodEnd",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'currency',s.currency,'openingBalance',s."openingBalance"::text,'periodDebits',s."periodDebits"::text,
        'periodCredits',s."periodCredits"::text,'closingBalance',s."closingBalance"::text,
        'itemCount',s."itemCount",'movementCount',s."movementCount",'contentHash',s."contentHash")
      AND s."statementPayload"->>'schemaVersion'='customer-statement.v1'
      AND s."statementPayload"#>>'{organization,id}'=s."organizationId"
      AND s."statementPayload"#>>'{customer,id}'=s."customerId"
      AND s."statementPayload"#>>'{statement,statementNumber}'=s."statementNumber"
      AND s."statementPayload"#>>'{statement,generatedById}'=s."generatedById"
      AND s."statementPayload"#>'{source,ledgerEntryIds}'=s."sourceLedgerEntryIds"
      AND EXISTS (SELECT FROM audit_logs a WHERE a."organizationId"=s."organizationId"
        AND a."entityType"='CustomerStatementSnapshot' AND a."entityId"=s.id
        AND a.action='CUSTOMER_STATEMENT_SNAPSHOT_CREATED' AND a."userId"=s."generatedById"
        AND a.changes#>>'{after,businessEventId}'=e.id AND a.changes#>>'{after,contentHash}'=s."contentHash"
        AND a.xmin=pg_current_xact_id()::xid)
      -- Only a statement entirely inside a single open period can qualify.
      -- Missing, overlapping, historical and cross-period scopes retain review.
      AND (SELECT count(*)=1 AND bool_and(p.status='OPEN' AND p."startDate"<=s."periodStart"
            AND p."endDate">=s."periodEnd") FROM accounting_periods p WHERE p."organizationId"=s."organizationId"
            AND p."startDate"<=s."periodEnd" AND p."endDate">=s."periodStart")
      AND NOT EXISTS (SELECT FROM accounting_periods p WHERE p."organizationId"=s."organizationId"
        AND p."endDate">=s."periodStart" AND (p.status='CLOSED' OR EXISTS (
          SELECT FROM close_pack_exports pack WHERE pack."organizationId"=p."organizationId"
            AND pack."periodId"=p.id AND pack."isCertified")))
  ) THEN RETURN NULL; END IF;

  PERFORM advance_close_source_revision(NEW."organizationId",TG_TABLE_NAME,NEW.id,TG_OP);
  RETURN NULL;
END $$;

-- Preserve the original bank-aware BEFORE trigger for every noncandidate,
-- including DELETE, updates to a prior publication and failed event transitions.
DROP TRIGGER close_source_revision_change ON business_events;
CREATE TRIGGER close_source_revision_change BEFORE DELETE ON business_events
  FOR EACH ROW EXECUTE FUNCTION invalidate_close_on_bank_source_change();
CREATE TRIGGER close_source_revision_insert BEFORE INSERT ON business_events
  FOR EACH ROW WHEN (NOT is_new_customer_statement_event(NEW))
  EXECUTE FUNCTION invalidate_close_on_bank_source_change();
CREATE TRIGGER close_source_revision_update BEFORE UPDATE ON business_events
  FOR EACH ROW WHEN (NOT is_new_customer_statement_apply(OLD,NEW,OLD.xmin=pg_current_xact_id()::xid))
  EXECUTE FUNCTION invalidate_close_on_bank_source_change();
CREATE CONSTRAINT TRIGGER verify_statement_close_insert AFTER INSERT ON business_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (is_new_customer_statement_event(NEW))
  EXECUTE FUNCTION verify_customer_statement_close_publication();
CREATE CONSTRAINT TRIGGER verify_statement_close_update AFTER UPDATE ON business_events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (is_new_customer_statement_apply(OLD,NEW,OLD.xmin=pg_current_xact_id()::xid))
  EXECUTE FUNCTION verify_customer_statement_close_publication();
COMMIT;
