BEGIN;

-- A retained correction points at exactly one approved source. Never edit the original evidence.
CREATE TABLE commercial_agent_reversals (
  id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL, "settlementId" TEXT NOT NULL,
  "changeId" TEXT REFERENCES commercial_agent_changes(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  "shortageId" TEXT REFERENCES commercial_agent_shortages(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  operation TEXT NOT NULL CHECK (operation IN ('RELEASE','DISPOSE','HOLD','RECOVER','WRITE_OFF','CHARGE','REPAY')),
  reference TEXT NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 100),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  version TEXT NOT NULL, "payloadHash" TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 500),
  "evidenceReference" TEXT NOT NULL CHECK (length(btrim("evidenceReference")) BETWEEN 3 AND 160),
  "requestedById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reviewedById" TEXT, "reviewedAt" TIMESTAMP(3), "reviewNote" TEXT, "reviewEvidence" TEXT,
  "stockEventId" TEXT UNIQUE REFERENCES business_events(id) ON DELETE RESTRICT,
  "journalEntryId" TEXT UNIQUE REFERENCES journal_entries(id) ON DELETE RESTRICT,
  CONSTRAINT agent_reversal_settlement_fk FOREIGN KEY ("organizationId","settlementId") REFERENCES commercial_agent_settlements("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY ("organizationId","requestedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  FOREIGN KEY ("organizationId","reviewedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CHECK (("changeId" IS NOT NULL)=(operation IN ('RELEASE','DISPOSE')) AND num_nonnulls("changeId","shortageId")=1),
  CHECK (CASE WHEN status='PENDING' THEN num_nonnulls("reviewedById","reviewedAt","reviewNote","reviewEvidence")=0
    ELSE num_nonnulls("reviewedById","reviewedAt","reviewNote","reviewEvidence")=4 AND "reviewedById"<>"requestedById"
      AND length(btrim("reviewNote")) BETWEEN 8 AND 500 AND length(btrim("reviewEvidence")) BETWEEN 3 AND 160 END),
  CHECK (("stockEventId" IS NOT NULL)=(status='APPROVED' AND operation<>'REPAY')
    AND (status='APPROVED' OR "journalEntryId" IS NULL))
);
CREATE UNIQUE INDEX agent_reversal_reference ON commercial_agent_reversals ("organizationId",reference);
CREATE INDEX agent_reversal_settlement ON commercial_agent_reversals ("organizationId","settlementId",status);
CREATE INDEX agent_reversal_change ON commercial_agent_reversals ("changeId",status);
CREATE INDEX agent_reversal_shortage ON commercial_agent_reversals ("shortageId",status);
CREATE UNIQUE INDEX agent_reversal_pending ON commercial_agent_reversals ("settlementId") WHERE status='PENDING';
CREATE UNIQUE INDEX agent_reversal_change_once ON commercial_agent_reversals ("changeId") WHERE status='APPROVED';
CREATE UNIQUE INDEX agent_reversal_shortage_once ON commercial_agent_reversals ("shortageId") WHERE status='APPROVED';

CREATE FUNCTION validate_agent_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s commercial_agent_settlements%ROWTYPE;
  original_entry text;
  original_requester text;
  original_reviewer text;
  supplement text;
  cost numeric;
  batch text;
  fields text[] := ARRAY['status','reviewedById','reviewedAt','reviewNote','reviewEvidence','stockEventId','journalEntryId'];
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='INSERT' AND NEW.status<>'PENDING') OR
     (TG_OP='UPDATE' AND (OLD.status<>'PENDING' OR NEW.status='PENDING' OR
       (to_jsonb(OLD)-fields) IS DISTINCT FROM (to_jsonb(NEW)-fields))) THEN
    RAISE EXCEPTION 'Retained reversal is immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT s FROM commercial_agent_settlements WHERE id=NEW."settlementId"
    AND "organizationId"=NEW."organizationId" AND status='APPROVED' AND NOT "isCancelled" FOR UPDATE;
  IF NEW."changeId" IS NOT NULL THEN
    SELECT "requestedById","reviewedById","journalEntryId","carryingValue"
      INTO STRICT original_requester,original_reviewer,original_entry,cost FROM commercial_agent_changes
      WHERE id=NEW."changeId" AND "organizationId"=s."organizationId" AND "settlementId"=s.id
        AND operation=NEW.operation AND status='APPROVED';
  ELSE
    SELECT q."requestedById",q."reviewedById",coalesce(q."journalEntryId",l."journalEntryId"),q."carryingValue",q."supplementaryId"
      INTO STRICT original_requester,original_reviewer,original_entry,cost,supplement
      FROM commercial_agent_shortages q LEFT JOIN journal_entry_lines l ON l.id=q."receiptLineId" AND l."organizationId"=q."organizationId"
      WHERE q.id=NEW."shortageId" AND q."organizationId"=s."organizationId" AND q."settlementId"=s.id
        AND q.operation=NEW.operation AND q.status='APPROVED';
  END IF;
  IF NEW."reviewedById" IN (s."submittedById",original_requester,original_reviewer) THEN
    RAISE EXCEPTION 'Independent reversal reviewer required' USING ERRCODE='23514';
  END IF;
  IF NEW.status='REJECTED' THEN RETURN NEW; END IF;
  IF EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r.status='APPROVED'
      AND (r."changeId"=NEW."changeId" OR r."shortageId"=NEW."shortageId"))
    OR EXISTS(SELECT 1 FROM commercial_agent_changes c WHERE c."settlementId"=s.id AND c.status='PENDING')
    OR EXISTS(SELECT 1 FROM commercial_agent_shortages q WHERE q."settlementId"=s.id AND q.status='PENDING')
    OR EXISTS(SELECT 1 FROM commercial_agent_shortages q WHERE q."settlementId"=s.id AND q.status='APPROVED'
      HAVING count(*) FILTER (WHERE operation='DISPUTE')>count(*) FILTER (WHERE operation='RESUME'))
    OR EXISTS(SELECT 1 FROM commercial_agent_shortages q WHERE q."chargeId"=NEW."shortageId" AND q.status='APPROVED'
      AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."shortageId"=q.id AND r.status='APPROVED'))
    OR EXISTS(SELECT 1 FROM commercial_agent_changes c WHERE c."settlementId"=supplement AND c.status IN ('PENDING','APPROVED')
      AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."changeId"=c.id AND r.status='APPROVED')) THEN
    RAISE EXCEPTION 'Reversal has unresolved dependencies' USING ERRCODE='23514';
  END IF;
  IF NEW.status='APPROVED' THEN
    IF (NEW."journalEntryId" IS NOT NULL) IS DISTINCT FROM (NEW.operation='REPAY' OR coalesce(cost,0)>0 AND NEW.operation IN ('CHARGE','WRITE_OFF','DISPOSE')) THEN
      RAISE EXCEPTION 'Invalid reversal journal' USING ERRCODE='23514';
    END IF;
    IF NEW."journalEntryId" IS NOT NULL THEN
      SELECT j."postingBatchId" INTO STRICT batch FROM journal_entries j
        JOIN ledger_posting_batches b ON b.id=j."postingBatchId" AND b."organizationId"=j."organizationId" AND b.status='POSTED'
        JOIN journal_entries o ON o.id=j."reversalOfEntryId" AND o."organizationId"=j."organizationId" AND o.status='POSTED'
        WHERE j.id=NEW."journalEntryId" AND j."organizationId"=s."organizationId" AND j.status='POSTED'
          AND j."postedById"=NEW."reviewedById" AND j."sourceType"='COMMERCIAL_AGENT_CONTROL'
          AND j."sourceId"='stock-reversal:'||NEW.id||':'||NEW.operation AND o.id=original_entry
          AND (NEW.operation<>'REPAY' OR NEW."reviewedById" NOT IN (o."createdById",o."postedById"));
    END IF;
    IF NEW.operation<>'REPAY' AND NOT EXISTS(SELECT 1 FROM business_events e WHERE e.id=NEW."stockEventId"
       AND e."organizationId"=s."organizationId" AND e.status='APPLIED' AND e."sourceId"=NEW.id
       AND e."eventType"='stock.commercial_agent.reversal' AND e."postingBatchId" IS NOT DISTINCT FROM batch) THEN
      RAISE EXCEPTION 'Invalid reversal stock event' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_reversal_retention BEFORE INSERT OR UPDATE OR DELETE ON commercial_agent_reversals
  FOR EACH ROW EXECUTE FUNCTION validate_agent_reversal();

-- Preserve the forward safeguards while computing remaining quantities and debts net of approved reversals.

CREATE OR REPLACE FUNCTION commercial_agent_validate_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original commercial_agent_settlements%ROWTYPE;
  item commercial_agent_settlement_lines%ROWTYPE;
  already_used NUMERIC;
  prior_line NUMERIC;
  prior_declared NUMERIC;
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='INSERT' AND NEW.status<>'PENDING') OR
    (TG_OP='UPDATE' AND (OLD.status<>'PENDING' OR NEW.status='PENDING' OR
      (to_jsonb(OLD)-ARRAY['status','reviewedAt','reviewedById','reviewNote','reviewEvidence','stockEventId','sourceTransactionId','carryingValue','adjustmentId','journalEntryId'])
      IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','reviewedAt','reviewedById','reviewNote','reviewEvidence','stockEventId','sourceTransactionId','carryingValue','adjustmentId','journalEntryId']))) THEN
    RAISE EXCEPTION 'Retained agent change is immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT original FROM commercial_agent_settlements WHERE id=NEW."settlementId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
  IF original.status<>'APPROVED' OR NEW."reviewedById"=original."submittedById" THEN
    RAISE EXCEPTION 'Independent review of approved evidence required' USING ERRCODE='23514';
  END IF;
  IF NEW.status='REJECTED' THEN RETURN NEW; END IF;
  IF EXISTS(SELECT 1 FROM commercial_agent_reversals WHERE "settlementId"=original.id AND status='PENDING')
    OR EXISTS(SELECT 1 FROM commercial_agent_shortages q JOIN commercial_agent_reversals r ON q.id=r."shortageId"
      WHERE q."supplementaryId"=original.id AND r.status IN ('PENDING','APPROVED')) THEN
    RAISE EXCEPTION 'Settlement subject to reversal' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT item FROM commercial_agent_settlement_lines WHERE "organizationId"=NEW."organizationId" AND "settlementId"=original.id AND "dispatchLineId"=NEW."dispatchLineId";
  IF NEW.operation='CORRECT' THEN
    SELECT COALESCE(sum("salesDelta") FILTER (WHERE "dispatchLineId"=NEW."dispatchLineId"),0),COALESCE(sum("declaredDelta"),0)
      INTO prior_line,prior_declared FROM commercial_agent_changes WHERE "settlementId"=original.id AND status='APPROVED' AND operation='CORRECT';
    IF EXISTS(SELECT 1 FROM commercial_agent_sale_postings WHERE "settlementId"=original.id)
      OR NEW."previousAmount"<>item."lineAmount"+prior_line OR NEW."previousDeclared"<>original."declaredCash"+prior_declared
      OR (item."soldQuantity"=0 AND NEW."lineAmount"<>0) THEN
      RAISE EXCEPTION 'Posted or stale settlement correction' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT COALESCE(sum(quantity),0) INTO already_used FROM commercial_agent_changes WHERE "settlementId"=original.id
      AND "dispatchLineId"=NEW."dispatchLineId" AND condition=NEW.condition AND status='APPROVED'
      AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."changeId"=commercial_agent_changes.id AND r.status='APPROVED');
    IF already_used+NEW.quantity > (CASE NEW.condition WHEN 'EXPIRED' THEN item."expiredQuantity" WHEN 'QUALITY' THEN item."qualityQuantity"
      ELSE item."damagedQuantity"-item."qualityQuantity"-item."expiredQuantity"-item."awaitingQuantity" END) THEN
      RAISE EXCEPTION 'Quarantine quantity exceeded' USING ERRCODE='23514';
    END IF;
    IF NEW.status='APPROVED' AND (
      NOT EXISTS(SELECT 1 FROM business_events WHERE id=NEW."stockEventId" AND "organizationId"=NEW."organizationId" AND status='APPLIED')
      OR NOT EXISTS(SELECT 1 FROM inventory_transactions WHERE id=NEW."sourceTransactionId" AND "organizationId"=NEW."organizationId" AND "referenceId"=original.id AND type='TRANSFER_IN')
      OR (NEW."adjustmentId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM stock_adjustments WHERE id=NEW."adjustmentId" AND "organizationId"=NEW."organizationId"))
      OR (NEW."journalEntryId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM journal_entries WHERE id=NEW."journalEntryId" AND "organizationId"=NEW."organizationId" AND "sourceId"=NEW."adjustmentId" AND status='POSTED'))
    ) THEN RAISE EXCEPTION 'Missing linked disposition evidence' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION validate_agent_shortage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source commercial_agent_settlements%ROWTYPE;
  available numeric;
  disputed integer;
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='INSERT' AND NEW.status<>'PENDING') OR
    (TG_OP='UPDATE' AND (OLD.status<>'PENDING' OR NEW.status='PENDING' OR
      (to_jsonb(OLD)-ARRAY['status','reviewedById','reviewedAt','reviewNote','reviewEvidence','stockEventId','sourceTransactionId','carryingValue','adjustmentId','journalEntryId','supplementaryId','receiptLineId'])
      IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','reviewedById','reviewedAt','reviewNote','reviewEvidence','stockEventId','sourceTransactionId','carryingValue','adjustmentId','journalEntryId','supplementaryId','receiptLineId']))) THEN
    RAISE EXCEPTION 'Retained shortage decision is immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT source FROM commercial_agent_settlements WHERE "organizationId"=NEW."organizationId" AND id=NEW."settlementId" FOR UPDATE;
  IF source.status<>'APPROVED' OR source."isCancelled" OR NEW."reviewedById"=source."submittedById" THEN
    RAISE EXCEPTION 'An independently reviewed approved source is required' USING ERRCODE='23514';
  END IF;
  IF NEW.status='REJECTED' THEN RETURN NEW; END IF;
  IF EXISTS(SELECT 1 FROM commercial_agent_reversals WHERE "settlementId"=source.id AND status='PENDING') THEN
    RAISE EXCEPTION 'Review pending reversal first' USING ERRCODE='23514';
  END IF;
  SELECT count(*) FILTER (WHERE operation='DISPUTE') - count(*) FILTER (WHERE operation='RESUME')
    INTO disputed FROM commercial_agent_shortages WHERE "settlementId"=source.id AND status='APPROVED';
  IF (disputed=1)<>(NEW.operation='RESUME') THEN
    RAISE EXCEPTION 'Resolve the active dispute first' USING ERRCODE='23514';
  END IF;
  IF NEW.quantity IS NOT NULL THEN
    SELECT l."missingQuantity" - coalesce((SELECT sum(c.quantity) FROM commercial_agent_shortages c
      WHERE c."settlementId"=source.id AND c."dispatchLineId"=l."dispatchLineId" AND c.status='APPROVED'
        AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."shortageId"=c.id AND r.status='APPROVED')),0)
    INTO STRICT available FROM commercial_agent_settlement_lines l
    WHERE l."organizationId"=NEW."organizationId" AND l."settlementId"=source.id AND l."dispatchLineId"=NEW."dispatchLineId";
    IF NEW.quantity>available THEN RAISE EXCEPTION 'Missing balance exceeded' USING ERRCODE='23514'; END IF;
  ELSIF NEW.operation='REPAY' THEN
    SELECT c."carryingValue" - coalesce((SELECT sum(p.amount) FROM commercial_agent_shortages p WHERE p."chargeId"=c.id AND p.status='APPROVED'
        AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."shortageId"=p.id AND r.status='APPROVED')),0)
    INTO STRICT available FROM commercial_agent_shortages c WHERE c.id=NEW."chargeId" AND c."settlementId"=source.id
      AND c."organizationId"=NEW."organizationId" AND c.status='APPROVED'
        AND NOT EXISTS(SELECT 1 FROM commercial_agent_reversals r WHERE r."shortageId"=c.id AND r.status='APPROVED') AND c.operation='CHARGE';
    IF NEW.amount>available OR NOT EXISTS(SELECT 1 FROM journal_entry_lines l WHERE l.id=NEW."proposedReceiptLineId"
      AND l."organizationId"=NEW."organizationId" AND l.credit=NEW.amount) THEN
      RAISE EXCEPTION 'Invalid shortage payment' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.status='APPROVED' AND NEW.quantity IS NOT NULL AND (
     NOT EXISTS(SELECT 1 FROM business_events WHERE id=NEW."stockEventId" AND "organizationId"=NEW."organizationId" AND status='APPLIED'
        AND "sourceId"=coalesce(NEW."supplementaryId",NEW."adjustmentId"))
     OR NOT EXISTS(SELECT 1 FROM inventory_transactions m JOIN commercial_agent_dispatch_lines d ON m."referenceId"=d."dispatchId"
        WHERE m.id=NEW."sourceTransactionId" AND m."organizationId"=NEW."organizationId" AND m.type='TRANSFER_IN'
          AND d.id=NEW."dispatchLineId" AND d."itemId"=m."itemId")
     OR (NEW."supplementaryId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commercial_agent_settlements s
       JOIN commercial_agent_settlement_lines l ON l."settlementId"=s.id AND l."dispatchLineId"=NEW."dispatchLineId"
       WHERE s.id=NEW."supplementaryId" AND s."organizationId"=NEW."organizationId" AND s."agentId"=source."agentId" AND s."locationId"=source."locationId"
         AND s.status='APPROVED' AND s."stockEventId"=NEW."stockEventId" AND s."countedCash"=0 AND l."missingQuantity"=0
         AND l."soldQuantity"=CASE WHEN NEW.operation='SALE' THEN NEW.quantity ELSE 0 END AND l."lineAmount"=coalesce(NEW.amount,0)
         AND l."saleableQuantity"=CASE WHEN NEW.operation='RECOVER' THEN NEW.quantity ELSE 0 END
         AND l."damagedQuantity"=CASE WHEN NEW.operation='HOLD' THEN NEW.quantity ELSE 0 END))
     OR (NEW."adjustmentId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM stock_adjustments WHERE id=NEW."adjustmentId" AND "organizationId"=NEW."organizationId"))
     OR (NEW."journalEntryId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM journal_entries WHERE id=NEW."journalEntryId" AND "organizationId"=NEW."organizationId"
         AND "sourceId"=NEW."adjustmentId" AND status='POSTED'))
  ) THEN RAISE EXCEPTION 'Incomplete shortage proof' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;

COMMIT;
