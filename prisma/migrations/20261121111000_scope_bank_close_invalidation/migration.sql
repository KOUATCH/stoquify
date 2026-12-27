BEGIN;

-- A missing or untrusted economic link has unknown scope. Only a verified bank
-- account and its tenant-owned source records can narrow a publication change.
CREATE FUNCTION bank_close_source_window(org TEXT, tab TEXT, row_data JSONB)
RETURNS TSRANGE LANGUAGE plpgsql STABLE AS $$
DECLARE
  provider TEXT := row_data->>'providerAccountId'; from_at TIMESTAMP; through_at TIMESTAMP;
  linked_from TIMESTAMP; linked_through TIMESTAMP; has_link BOOLEAN := false; supplied TEXT;
  ref_row JSONB; ref_window TSRANGE; ref RECORD;
BEGIN
  IF row_data IS NULL OR org IS NULL THEN RETURN NULL; END IF;
  IF tab='business_events' THEN
    IF row_data->>'eventType'='payment.statement.imported' AND row_data->>'sourceType'='PAYMENT_RECONCILIATION' THEN
      SELECT to_jsonb(f) INTO ref_row FROM statement_files f WHERE f.id=row_data->>'sourceId' AND f."organizationId"=org
        AND f.id=row_data#>>'{payload,statementFileId}' AND f."fileHash"=row_data#>>'{payload,fileHash}';
      RETURN bank_close_source_window(org,'statement_files',ref_row);
    END IF;
    IF row_data->>'eventType' IN ('payment.reconciliation.signed','payment.reconciliation.certificate.exported') AND row_data->>'sourceType'='PAYMENT_RECONCILIATION' THEN
      SELECT to_jsonb(r) INTO ref_row FROM reconciliation_runs r WHERE r.id=row_data->>'sourceId' AND r."organizationId"=org
        AND r.id=row_data#>>'{payload,runId}' AND r."providerAccountId"=row_data#>>'{payload,providerAccountId}'
        AND r."certificateHash"=row_data#>>'{payload,certificateHash}' AND r.status='SIGNED';
      RETURN bank_close_source_window(org,'reconciliation_runs',ref_row);
    END IF;
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM provider_accounts a JOIN payment_rails r ON r.id=a."paymentRailId" AND r."organizationId"=org
    WHERE a.id=provider AND a."organizationId"=org AND r.type='BANK_TRANSFER') THEN RETURN NULL; END IF;
  IF tab='statement_files' THEN
    IF row_data->>'sourceType' IS DISTINCT FROM 'BANK_STATEMENT' THEN RETURN NULL; END IF;
    from_at := (row_data->>'periodStart')::timestamp;
    through_at := (row_data->>'periodEnd')::timestamp;
    IF from_at IS NULL OR through_at IS NULL OR through_at<from_at THEN RETURN NULL; END IF;
    RETURN tsrange(from_at,through_at,'[]');
  ELSIF tab='statement_lines' THEN
    from_at := (row_data->>'occurredAt')::timestamp;
    IF from_at IS NULL OR NOT EXISTS (SELECT 1 FROM statement_files f WHERE f.id=row_data->>'statementFileId'
      AND f."organizationId"=org AND f."providerAccountId"=provider AND f."sourceType"='BANK_STATEMENT') THEN RETURN NULL; END IF;
    RETURN tsrange(from_at,from_at,'[]');
  ELSIF tab='reconciliation_runs' THEN
    from_at := (row_data->>'periodStart')::timestamp; through_at := (row_data->>'periodEnd')::timestamp;
    IF from_at IS NULL OR through_at IS NULL OR through_at<=from_at OR row_data->>'businessDate' IS NULL THEN RETURN NULL; END IF;
    from_at := least(from_at,(row_data->>'businessDate')::timestamp);
    through_at := greatest(through_at-interval '1 millisecond',(row_data->>'businessDate')::timestamp);
    IF row_data->>'accountingPeriodId' IS NOT NULL THEN
      SELECT a."startDate",a."endDate" INTO linked_from,linked_through FROM accounting_periods a
      WHERE a.id=row_data->>'accountingPeriodId' AND a."organizationId"=org;
      IF NOT FOUND THEN RETURN NULL; END IF;
      from_at := least(from_at,linked_from); through_at := greatest(through_at,linked_through);
    END IF;
    RETURN tsrange(from_at,CASE WHEN row_data->>'status'='NEEDS_REVIEW' THEN NULL ELSE through_at END,'[]');
  ELSIF tab IN ('provider_events','payment_transactions') THEN
    from_at := (row_data->>'occurredAt')::timestamp;
    IF tab='provider_events' THEN from_at := least(from_at,(row_data->>'receivedAt')::timestamp); END IF;
    IF from_at IS NULL THEN RETURN NULL; END IF;
    RETURN tsrange(from_at,NULL,'[)');
  ELSIF tab IN ('match_records','payment_exceptions','suspense_items') THEN
    -- All supplied links must resolve, including earlier transactions or statement
    -- lines. Outstanding exceptions and suspense carry forward from the earliest.
    FOR ref IN SELECT * FROM (VALUES
      ('reconciliationRunId','reconciliation_runs'),('paymentTransactionId','payment_transactions'),
      ('statementLineId','statement_lines'),('providerEventId','provider_events'),('suspenseItemId','suspense_items')
    ) AS refs(field,table_name) LOOP
      supplied := row_data->>ref.field;
      IF supplied IS NULL THEN CONTINUE; END IF;
      EXECUTE format('SELECT to_jsonb(s) FROM %I s WHERE s.id=$1 AND s."organizationId"=$2 AND s."providerAccountId"=$3',ref.table_name)
        INTO ref_row USING supplied,org,provider;
      ref_window := bank_close_source_window(org,ref.table_name,ref_row);
      IF ref_window IS NULL THEN RETURN NULL; END IF;
      from_at := least(from_at,lower(ref_window)); has_link := true;
    END LOOP;
    IF has_link THEN RETURN tsrange(from_at,NULL,'[)'); END IF;
  END IF;
  RETURN NULL;
END; $$;

-- Keep the organization revision and evidence ledger ordered for all publishers.
-- Only the assessments that consume the old or new economic dates become stale.
CREATE FUNCTION advance_bank_close_revision(org TEXT, tab TEXT, source_id TEXT, op TEXT, previous_window TSRANGE, next_window TSRANGE)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE next_revision BIGINT; stale JSONB; affected RECORD;
BEGIN
  INSERT INTO close_source_revisions ("organizationId",revision,"updatedAt") VALUES(org,1,clock_timestamp())
  ON CONFLICT ("organizationId") DO UPDATE SET revision=close_source_revisions.revision+1,"updatedAt"=clock_timestamp()
  RETURNING revision INTO next_revision;
  INSERT INTO close_source_changes ("organizationId",revision,"sourceTable","sourceId",operation,"recordedAt")
    VALUES(org,next_revision,tab,source_id,op,clock_timestamp());
  stale := jsonb_build_object('status','EVIDENCE_STALE','sourceCode','CLOSE_SOURCE_REVISION_CHANGED','sourceTable',tab,
    'sourceId',source_id,'operation',op,'sourceRevision',next_revision::text,'detectedAt',clock_timestamp(),
    'staleReason','Bank evidence for this close period changed. Run a new close assessment.');
  FOR affected IN SELECT r.id FROM close_runs r JOIN accounting_periods p ON p.id=r."periodId" AND p."organizationId"=org
    WHERE r."organizationId"=org AND (tsrange(p."startDate",p."endDate",'[]') && previous_window OR tsrange(p."startDate",p."endDate",'[]') && next_window)
      AND (r.status IN ('RUNNING','READY','CERTIFIED','EXPORTED') OR EXISTS (SELECT 1 FROM close_pack_exports x
        WHERE x."closeRunId"=r.id AND x."organizationId"=org AND x."isCertified" AND COALESCE(x.metadata#>>'{staleState,status}','')<>'EVIDENCE_STALE'))
    ORDER BY r.id LOOP
    UPDATE close_runs SET status=CASE WHEN status IN ('RUNNING','READY','CERTIFIED','EXPORTED') THEN 'BLOCKED'::"CloseRunStatus" ELSE status END,
      metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('staleState',stale),"updatedAt"=clock_timestamp() WHERE id=affected.id AND "organizationId"=org;
    UPDATE close_pack_exports SET metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('staleState',stale)
      WHERE "closeRunId"=affected.id AND "organizationId"=org AND "isCertified" AND COALESCE(metadata#>>'{staleState,status}','')<>'EVIDENCE_STALE';
  END LOOP;
END; $$;

CREATE FUNCTION invalidate_close_on_bank_source_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before_row JSONB; after_row JSONB; org TEXT; previous_window TSRANGE; next_window TSRANGE;
BEGIN
  IF TG_OP<>'INSERT' THEN before_row:=to_jsonb(OLD); END IF;
  IF TG_OP<>'DELETE' THEN after_row:=to_jsonb(NEW); END IF;
  IF TG_OP='UPDATE' AND before_row=after_row THEN RETURN NEW; END IF;
  -- Preserve the existing exception for the close service's own successful evidence events.
  IF TG_TABLE_NAME='business_events'
    AND (before_row IS NULL OR (before_row->>'eventType' LIKE 'close.%' AND before_row->>'status' NOT IN ('FAILED','REJECTED')))
    AND (after_row IS NULL OR (after_row->>'eventType' LIKE 'close.%' AND after_row->>'status' NOT IN ('FAILED','REJECTED'))) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  FOR org IN SELECT DISTINCT unnest(ARRAY[before_row->>'organizationId',after_row->>'organizationId']) ORDER BY 1 LOOP
    IF org IS NULL THEN CONTINUE; END IF;
    previous_window:=NULL; next_window:=NULL;
    IF before_row->>'organizationId'=org THEN previous_window:=bank_close_source_window(org,TG_TABLE_NAME,before_row); END IF;
    IF after_row->>'organizationId'=org THEN next_window:=bank_close_source_window(org,TG_TABLE_NAME,after_row); END IF;
    IF (before_row->>'organizationId'=org AND previous_window IS NULL) OR (after_row->>'organizationId'=org AND next_window IS NULL) THEN
      PERFORM advance_close_source_revision(org,TG_TABLE_NAME,COALESCE(after_row->>'id',before_row->>'id'),TG_OP);
    ELSE
      PERFORM advance_bank_close_revision(org,TG_TABLE_NAME,COALESCE(after_row->>'id',before_row->>'id'),TG_OP,previous_window,next_window);
    END IF;
  END LOOP;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END; $$;

DO $$ DECLARE tab TEXT; BEGIN
  FOREACH tab IN ARRAY ARRAY['statement_files','statement_lines','reconciliation_runs','payment_transactions','provider_events',
    'match_records','suspense_items','payment_exceptions','business_events'] LOOP
    EXECUTE format('DROP TRIGGER close_source_revision_change ON %I',tab);
    EXECUTE format('CREATE TRIGGER close_source_revision_change BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION invalidate_close_on_bank_source_change()',tab);
  END LOOP;
END; $$;
COMMIT;
