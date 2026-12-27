BEGIN;

-- A native return can change today's stock and receivables without changing the invoice month.
-- Collect the exact source identities under the same tenant revision lock used for publication.
CREATE TABLE delivery_return_close_scopes (
 id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES organizations(id),
 "returnId" text NOT NULL REFERENCES delivery_customer_returns(id), kind text NOT NULL CHECK(kind IN ('RESTOCK','CREDIT')),
 "periodId" text NOT NULL REFERENCES accounting_periods(id), "effectiveAt" timestamp(3) NOT NULL,
 "transactionId" text NOT NULL DEFAULT pg_current_xact_id()::text, "openingLevel" jsonb,
 UNIQUE("organizationId","transactionId"), UNIQUE("returnId",kind)
);
CREATE TABLE delivery_return_close_changes (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "scopeId" text NOT NULL REFERENCES delivery_return_close_scopes(id),
 "sourceTable" text NOT NULL, "sourceId" text, operation text NOT NULL
);
CREATE INDEX delivery_return_close_changes_scope ON delivery_return_close_changes("scopeId", id);
CREATE TRIGGER immutable_scope BEFORE UPDATE OR DELETE ON delivery_return_close_scopes FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE TRIGGER immutable_change BEFORE UPDATE OR DELETE ON delivery_return_close_changes FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();

CREATE TABLE delivery_return_close_publications ("scopeId" text PRIMARY KEY REFERENCES delivery_return_close_scopes(id));
CREATE TRIGGER immutable_publication BEFORE UPDATE OR DELETE ON delivery_return_close_publications FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();

CREATE FUNCTION qualify_delivery_return_close_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q record;
BEGIN
 SELECT r."receivedAt",r.xmin::text AS receipt_tx,r."locationId",l."itemId",original."endDate",p."startDate" INTO q
 FROM delivery_customer_returns r JOIN delivery_shipment_lines l ON l.id=r."shipmentLineId"
 JOIN delivery_billing_outcomes b ON b.id=r."billingOutcomeId" AND b."organizationId"=r."organizationId"
 JOIN journal_entries j ON j.id=b."journalEntryId" AND j."organizationId"=b."organizationId"
 JOIN accounting_periods original ON original.id=j."periodId" AND original."organizationId"=r."organizationId" AND original.status='CLOSED'
 JOIN accounting_periods p ON p.id=NEW."periodId" AND p."organizationId"=r."organizationId" AND p.status='OPEN'
   AND p."startDate">original."endDate" AND NEW."effectiveAt" BETWEEN p."startDate" AND p."endDate"
 WHERE r.id=NEW."returnId" AND r."organizationId"=NEW."organizationId" AND r.disposition='RESTOCK'
 FOR SHARE OF r,original,p;
 IF NOT FOUND OR NEW."transactionId"<>pg_current_xact_id()::text OR
    (NEW.kind='RESTOCK' AND (NEW.id<>NEW."returnId" OR q.receipt_tx<>(NEW."transactionId"::xid8::xid)::text OR NEW."effectiveAt"<>q."receivedAt" AT TIME ZONE 'UTC')) OR
    (NEW.kind='CREDIT' AND (NEW."effectiveAt"::date<(q."receivedAt" AT TIME ZONE 'UTC')::date OR EXISTS(SELECT FROM delivery_customer_return_credits WHERE "returnId"=NEW."returnId"))) THEN
   RAISE EXCEPTION 'A scoped return correction requires an original closed invoice, new evidence and a later open period' USING ERRCODE='23514';
 END IF;
 PERFORM 1 FROM close_source_revisions WHERE "organizationId"=NEW."organizationId" FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Missing original certified revision' USING ERRCODE='23514'; END IF;
 IF NEW.kind='RESTOCK' THEN
   SELECT to_jsonb(i) INTO NEW."openingLevel" FROM inventory_levels i WHERE i."itemId"=q."itemId" AND i."locationId"=q."locationId" FOR UPDATE;
 ELSE NEW."openingLevel":=NULL; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER qualify_scope BEFORE INSERT ON delivery_return_close_scopes FOR EACH ROW EXECUTE FUNCTION qualify_delivery_return_close_scope();

-- Retain the preceding full-invalidation function and its dependencies. Unqualified
-- operations continue through the original code at the time of the source write.
DO $$ BEGIN
 EXECUTE replace(pg_get_functiondef('advance_close_source_revision(text,text,text,text)'::regprocedure),
   'FUNCTION public.advance_close_source_revision(', 'FUNCTION public.advance_unscoped_close_source_revision(');
END $$;
CREATE OR REPLACE FUNCTION advance_close_source_revision(org text,source_table text,source_id text,operation_name text)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE scope_id text := nullif(current_setting('stoquify.delivery_return_close_scope',true),'');
BEGIN
 IF scope_id IS NOT NULL AND source_table IN ('business_events','inventory_levels','inventory_transactions','ledger_posting_batches','journal_entries','journal_entry_lines','accounting_source_links')
 AND operation_name IN ('INSERT','UPDATE') AND EXISTS(SELECT FROM delivery_return_close_scopes s WHERE s.id=scope_id
   AND s."organizationId"=org AND s."transactionId"=pg_current_xact_id()::text AND NOT EXISTS(SELECT FROM delivery_return_close_publications p WHERE p."scopeId"=s.id)) THEN
   INSERT INTO delivery_return_close_changes("scopeId","sourceTable","sourceId",operation) VALUES(scope_id,source_table,source_id,operation_name);
 ELSE PERFORM advance_unscoped_close_source_revision(org,source_table,source_id,operation_name); END IF;
END $$;

-- Source dates carry forward into later stock balances, trial balances and AR aging.
CREATE FUNCTION advance_dated_return_close_revision(org text,tab text,source_id text,op text,from_at timestamp)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE next_revision bigint; stale jsonb; affected record;
BEGIN
 UPDATE close_source_revisions SET revision=revision+1,"updatedAt"=clock_timestamp() WHERE "organizationId"=org RETURNING revision INTO next_revision;
 INSERT INTO close_source_changes("organizationId",revision,"sourceTable","sourceId",operation,"recordedAt")
 VALUES(org,next_revision,tab,source_id,op,clock_timestamp());
 stale:=jsonb_build_object('status','EVIDENCE_STALE','sourceCode','CLOSE_SOURCE_REVISION_CHANGED','sourceTable',tab,
   'sourceId',source_id,'operation',op,'sourceRevision',next_revision::text,'detectedAt',clock_timestamp(),
   'staleReason','A posted customer return changed evidence from its correction period forward.');
 FOR affected IN SELECT r.id FROM close_runs r JOIN accounting_periods p ON p.id=r."periodId" AND p."organizationId"=org
   WHERE r."organizationId"=org AND p."endDate">=from_at AND (r.status IN ('RUNNING','READY','CERTIFIED','EXPORTED')
   OR EXISTS(SELECT FROM close_pack_exports x WHERE x."closeRunId"=r.id AND x."organizationId"=org AND x."isCertified"
    AND coalesce(x.metadata#>>'{staleState,status}','')<>'EVIDENCE_STALE')) ORDER BY r.id
 LOOP
   UPDATE close_runs SET status=CASE WHEN status IN ('RUNNING','READY','CERTIFIED','EXPORTED') THEN 'BLOCKED'::"CloseRunStatus" ELSE status END,
     metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('staleState',stale),"updatedAt"=clock_timestamp() WHERE id=affected.id AND "organizationId"=org;
   UPDATE close_pack_exports SET metadata=coalesce(metadata,'{}'::jsonb)||jsonb_build_object('staleState',stale)
     WHERE "organizationId"=org AND "closeRunId"=affected.id AND "isCertified" AND coalesce(metadata#>>'{staleState,status}','')<>'EVIDENCE_STALE';
 END LOOP;
END $$;

CREATE FUNCTION publish_delivery_return_close_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r delivery_customer_returns%ROWTYPE; journal_id text; batch_id text; movement_id text; event_id text;
 lifecycle_id text; changed delivery_return_close_changes%ROWTYPE; actual jsonb; approved boolean; level_id text;
 level_ok boolean := false; org text:=NEW."organizationId"; cleared text[]:=ARRAY['quantityOnHand','quantityAvailable','averageCost','totalValue','version','lastTransactionAt','updatedAt'];
BEGIN
 SELECT * INTO STRICT r FROM delivery_customer_returns WHERE id=NEW."returnId" AND "organizationId"=org;
 IF NEW.kind='RESTOCK' THEN
   SELECT rr."issueReversalJournalId",rr."stockMovementId",e.id INTO journal_id,movement_id,event_id
   FROM delivery_customer_return_receipts rr JOIN business_events e ON e."organizationId"=rr."organizationId"
   AND e."sourceId"=rr."returnId" AND e."sourceType"='DELIVERY_GOODS_ISSUE' AND e."eventType"='delivery.return.stock_received'
   AND e.status='APPLIED' AND e."actorId"=r."receivedById"
   WHERE rr."returnId"=NEW."returnId" AND rr."organizationId"=org AND rr.xmin=(NEW."transactionId"::xid8::xid);
   IF NOT FOUND THEN RAISE EXCEPTION 'Missing scoped stock return outcome' USING ERRCODE='23514'; END IF;
   SELECT i.id,to_jsonb(i) INTO level_id,actual FROM inventory_levels i JOIN inventory_transactions m ON m."itemId"=i."itemId" AND m."locationId"=i."locationId"
     WHERE m.id=movement_id AND m."organizationId"=org AND m."effectiveAt"=NEW."effectiveAt" AND m.quantity=r.quantity AND m."totalCost"=r."stockCost";
   IF NEW."openingLevel" IS NOT NULL AND actual IS NOT NULL THEN
     level_ok:=(NEW."openingLevel"-cleared)=(actual-cleared) AND
       (actual->>'quantityOnHand')::numeric=(NEW."openingLevel"->>'quantityOnHand')::numeric+r.quantity AND
       (actual->>'quantityAvailable')::numeric=(NEW."openingLevel"->>'quantityAvailable')::numeric+r.quantity AND
       (actual->>'totalValue')::numeric=(NEW."openingLevel"->>'totalValue')::numeric+r."stockCost" AND
       (actual->>'version')::int=(NEW."openingLevel"->>'version')::int+1 AND
       (actual->>'averageCost')::numeric=round((actual->>'totalValue')::numeric/nullif((actual->>'quantityOnHand')::numeric,0),2) AND
       (actual->>'lastTransactionAt')::timestamp>=NEW."effectiveAt"::date;
   END IF;
 ELSE
   SELECT c."journalEntryId",c."businessEventId",s."businessEventId" INTO journal_id,event_id,lifecycle_id
     FROM delivery_customer_return_credits c JOIN customer_receivable_document_states s ON s."documentId"=c."receivableDocumentId"
       AND s."organizationId"=c."organizationId" AND s."sourceId"=c.id AND s.metadata->>'deliveryCreditPostingEventId'=c."businessEventId"
     WHERE c.id=NEW.id AND c."returnId"=r.id AND c."organizationId"=org AND c.xmin=(NEW."transactionId"::xid8::xid)
       AND c."effectiveAt" AT TIME ZONE 'UTC'=NEW."effectiveAt";
   IF NOT FOUND THEN RAISE EXCEPTION 'Missing scoped financial return outcome' USING ERRCODE='23514'; END IF;
 END IF;
 IF journal_id IS NOT NULL THEN
   SELECT j."postingBatchId" INTO batch_id FROM journal_entries j WHERE j.id=journal_id AND j."organizationId"=org
     AND j."periodId"=NEW."periodId" AND j."entryDate"=NEW."effectiveAt" AND j."sourceId"=NEW.id AND j.status='POSTED';
   IF batch_id IS NULL THEN RAISE EXCEPTION 'Correction journal date and open period must reconcile' USING ERRCODE='23514'; END IF;
 END IF;
 INSERT INTO delivery_return_close_publications("scopeId") VALUES(NEW.id);
 FOR changed IN SELECT * FROM delivery_return_close_changes WHERE "scopeId"=NEW.id ORDER BY id LOOP
   approved:=CASE changed."sourceTable"
    WHEN 'business_events' THEN changed."sourceId" IN (event_id,lifecycle_id)
    WHEN 'inventory_transactions' THEN changed."sourceId"=movement_id AND changed.operation='INSERT'
    WHEN 'inventory_levels' THEN changed."sourceId"=level_id AND level_ok AND changed.operation='UPDATE'
    WHEN 'ledger_posting_batches' THEN changed."sourceId"=batch_id
    WHEN 'journal_entries' THEN changed."sourceId"=journal_id AND changed.operation='INSERT'
    WHEN 'journal_entry_lines' THEN changed.operation='INSERT' AND EXISTS(SELECT FROM journal_entry_lines l WHERE l.id=changed."sourceId" AND l."organizationId"=org AND l."journalEntryId"=journal_id)
    WHEN 'accounting_source_links' THEN changed.operation='INSERT' AND EXISTS(SELECT FROM accounting_source_links l WHERE l.id=changed."sourceId" AND l."organizationId"=org AND l."journalEntryId"=journal_id AND l."postingBatchId"=batch_id AND l."sourceId"=NEW.id AND l."sourceDate"=NEW."effectiveAt")
    ELSE false END;
   -- Updates to an existing event/batch are amendments unless the same correction
   -- inserted the new row. Multiple mutations of one field-set are ambiguous.
   IF changed.operation='UPDATE' AND changed."sourceTable" IN ('business_events','ledger_posting_batches') THEN
     approved:=approved AND EXISTS(SELECT FROM delivery_return_close_changes earlier WHERE earlier."scopeId"=NEW.id AND earlier."sourceTable"=changed."sourceTable" AND earlier."sourceId"=changed."sourceId" AND earlier.operation='INSERT' AND earlier.id<changed.id);
   END IF;
   IF (SELECT count(*) FROM delivery_return_close_changes c WHERE c."scopeId"=NEW.id AND c."sourceTable"=changed."sourceTable" AND c."sourceId"=changed."sourceId" AND c.operation=changed.operation)>1 THEN approved:=false; END IF;
   IF approved IS TRUE THEN PERFORM advance_dated_return_close_revision(org,changed."sourceTable",changed."sourceId",changed.operation,NEW."effectiveAt");
   ELSE PERFORM advance_unscoped_close_source_revision(org,changed."sourceTable",changed."sourceId",changed.operation); END IF;
 END LOOP;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER publish_qualified_return_close AFTER INSERT ON delivery_return_close_scopes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION publish_delivery_return_close_scope();
CREATE FUNCTION require_billed_return_close_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r_id text:=NEW."returnId"; org text:=NEW."organizationId"; closed_at timestamp;
BEGIN
 SELECT p."endDate" INTO closed_at FROM delivery_customer_returns r JOIN delivery_billing_outcomes b ON b.id=r."billingOutcomeId"
 JOIN journal_entries j ON j.id=b."journalEntryId" JOIN accounting_periods p ON p.id=j."periodId" AND p."organizationId"=org AND p.status='CLOSED'
 WHERE r.id=r_id AND r."organizationId"=org;
 IF closed_at IS NOT NULL AND NOT EXISTS(SELECT FROM delivery_return_close_scopes sc
  WHERE sc."returnId"=r_id AND sc."organizationId"=org AND sc.kind=CASE WHEN TG_TABLE_NAME='delivery_customer_return_credits' THEN 'CREDIT' ELSE 'RESTOCK' END
    AND sc."transactionId"=pg_current_xact_id()::text AND sc."effectiveAt">closed_at) THEN
  RAISE EXCEPTION 'This closed invoice requires its native open-period correction scope' USING ERRCODE='23514';
 END IF; RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_scoped_credit AFTER INSERT ON delivery_customer_return_credits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_billed_return_close_scope();
CREATE CONSTRAINT TRIGGER require_scoped_restock AFTER INSERT ON delivery_customer_return_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_billed_return_close_scope();
COMMIT;
