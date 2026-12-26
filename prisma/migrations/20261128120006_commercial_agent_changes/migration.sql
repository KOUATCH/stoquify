BEGIN;

ALTER TABLE commercial_agent_cases ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX agent_cases_category_revision_key ON commercial_agent_cases ("organizationId", "settlementId", category, revision);
DROP INDEX "commercial_agent_cases_organizationId_settlementId_category_key";

CREATE TABLE commercial_agent_changes (
 id TEXT PRIMARY KEY,
 "organizationId" TEXT NOT NULL, "settlementId" TEXT NOT NULL, "dispatchLineId" TEXT NOT NULL,
 operation TEXT NOT NULL CHECK (operation IN ('CORRECT','RELEASE','DISPOSE')),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
 reference TEXT NOT NULL CHECK (reference = upper(btrim(reference)) AND reference <> ''),
 version TEXT NOT NULL, "payloadHash" TEXT NOT NULL,
 reason TEXT NOT NULL CHECK (btrim(reason) <> ''), "evidenceReference" TEXT NOT NULL CHECK (btrim("evidenceReference") <> ''),
 "requestedById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 condition TEXT, quantity DECIMAL(12,3),
 "previousAmount" DECIMAL(14,2), "lineAmount" DECIMAL(14,2), "previousDeclared" DECIMAL(14,2), "declaredCash" DECIMAL(14,2),
 "salesDelta" DECIMAL(14,2), "declaredDelta" DECIMAL(14,2),
 "reviewedAt" TIMESTAMP(3), "reviewedById" TEXT, "reviewNote" TEXT, "reviewEvidence" TEXT,
 "stockEventId" TEXT REFERENCES business_events(id) ON DELETE RESTRICT,
 "sourceTransactionId" TEXT REFERENCES inventory_transactions(id) ON DELETE RESTRICT,
 "carryingValue" DECIMAL(14,2),
 "adjustmentId" TEXT REFERENCES stock_adjustments(id) ON DELETE RESTRICT,
 "journalEntryId" TEXT REFERENCES journal_entries(id) ON DELETE RESTRICT,
 CONSTRAINT agent_changes_source_fk FOREIGN KEY ("organizationId","settlementId") REFERENCES commercial_agent_settlements("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT agent_changes_line_fk FOREIGN KEY ("settlementId","dispatchLineId") REFERENCES commercial_agent_settlement_lines("settlementId","dispatchLineId") ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT agent_changes_requester_fk FOREIGN KEY ("organizationId","requestedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT agent_changes_reviewer_fk FOREIGN KEY ("organizationId","reviewedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT agent_change_payload CHECK ((
    CASE WHEN operation='CORRECT' THEN
      quantity IS NULL AND condition IS NULL AND "previousAmount">=0 AND "lineAmount">=0 AND "previousDeclared">=0 AND "declaredCash">=0
      AND "salesDelta"="lineAmount"-"previousAmount" AND "declaredDelta"="declaredCash"-"previousDeclared"
      AND ("salesDelta"<>0 OR "declaredDelta"<>0)
    ELSE quantity>0 AND condition IN ('DAMAGED','QUALITY','EXPIRED') AND (operation<>'RELEASE' OR condition<>'EXPIRED')
      AND num_nonnulls("previousAmount","lineAmount","previousDeclared","declaredCash","salesDelta","declaredDelta")=0
    END) IS TRUE),
 CONSTRAINT agent_change_independent CHECK ((
    CASE WHEN status='PENDING' THEN num_nonnulls("reviewedAt","reviewedById","reviewNote","reviewEvidence")=0
    ELSE "reviewedAt" IS NOT NULL AND "reviewedById"<>"requestedById" AND btrim("reviewNote")<>'' AND btrim("reviewEvidence")<>'' END) IS TRUE),
 CONSTRAINT agent_change_result CHECK ((
    CASE WHEN status='APPROVED' AND operation<>'CORRECT' THEN
      "stockEventId" IS NOT NULL AND "sourceTransactionId" IS NOT NULL AND "carryingValue">=0
      AND (CASE WHEN operation='DISPOSE' THEN "adjustmentId" IS NOT NULL AND ("carryingValue"=0 OR "journalEntryId" IS NOT NULL)
       ELSE "adjustmentId" IS NULL AND "journalEntryId" IS NULL END)
    ELSE num_nonnulls("stockEventId","sourceTransactionId","carryingValue","adjustmentId","journalEntryId")=0 END) IS TRUE)
);
CREATE UNIQUE INDEX agent_changes_reference_key ON commercial_agent_changes ("organizationId",reference);
CREATE UNIQUE INDEX agent_changes_pending_key ON commercial_agent_changes ("organizationId","settlementId") WHERE status='PENDING';
CREATE UNIQUE INDEX "commercial_agent_changes_stockEventId_key" ON commercial_agent_changes ("stockEventId");
CREATE UNIQUE INDEX "commercial_agent_changes_adjustmentId_key" ON commercial_agent_changes ("adjustmentId");
CREATE UNIQUE INDEX "commercial_agent_changes_journalEntryId_key" ON commercial_agent_changes ("journalEntryId");
CREATE INDEX agent_changes_source_idx ON commercial_agent_changes ("organizationId","settlementId",status);

-- One proposal, one independent final decision. Never mutate original approved evidence.
CREATE FUNCTION commercial_agent_validate_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
      AND "dispatchLineId"=NEW."dispatchLineId" AND condition=NEW.condition AND status='APPROVED';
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
CREATE TRIGGER agent_change_retention BEFORE INSERT OR UPDATE OR DELETE ON commercial_agent_changes FOR EACH ROW EXECUTE FUNCTION commercial_agent_validate_change();

COMMIT;
