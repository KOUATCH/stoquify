BEGIN;

CREATE OR REPLACE FUNCTION bank_close_source_window(org TEXT, tab TEXT, row_data JSONB)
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
    -- An undated provider event may be linked to an exception in any close period.
    -- Its upload date cannot prove the economic issue arose after a signed close.
    IF from_at IS NULL THEN RETURN NULL; END IF;
    IF tab='provider_events' THEN from_at := least(from_at,(row_data->>'receivedAt')::timestamp); END IF;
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

COMMIT;
