BEGIN;

-- A shortage is a claim on a particular original handover. Reviewing an incident
-- alone never consumes stock or recognizes a payment.
CREATE TABLE commercial_agent_shortages (
 id TEXT PRIMARY KEY,
 "organizationId" TEXT NOT NULL, "settlementId" TEXT NOT NULL, "dispatchLineId" TEXT,
 reference TEXT NOT NULL CHECK (reference=upper(btrim(reference)) AND reference<>''),
 version TEXT NOT NULL, "payloadHash" TEXT NOT NULL CHECK ("payloadHash" ~ '^[0-9a-f]{64}$'),
 operation TEXT NOT NULL CHECK (operation IN ('RECOVER','HOLD','SALE','WRITE_OFF','CHARGE','REPAY','DISPUTE','RESUME')),
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
 quantity DECIMAL(12,3) CHECK (quantity>0), amount DECIMAL(14,2) CHECK (amount>0),
 acknowledged BOOLEAN NOT NULL DEFAULT FALSE, inspected BOOLEAN NOT NULL DEFAULT FALSE,
 "posSessionId" TEXT REFERENCES pos_sessions(id) ON DELETE RESTRICT,
 "receivableAccountId" TEXT REFERENCES chart_of_accounts(id) ON DELETE RESTRICT,
 "chargeId" TEXT REFERENCES commercial_agent_shortages(id) ON DELETE RESTRICT,
 "proposedReceiptLineId" TEXT REFERENCES journal_entry_lines(id) ON DELETE RESTRICT,
 "receiptLineId" TEXT UNIQUE CONSTRAINT shortage_receipt_fk REFERENCES journal_entry_lines(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 reason TEXT NOT NULL CHECK (btrim(reason)<>''), "evidenceReference" TEXT NOT NULL CHECK (btrim("evidenceReference")<>''),
 "requestedById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "reviewedById" TEXT, "reviewedAt" TIMESTAMP(3), "reviewNote" TEXT, "reviewEvidence" TEXT,
 "stockEventId" TEXT UNIQUE REFERENCES business_events(id) ON DELETE RESTRICT,
 "sourceTransactionId" TEXT REFERENCES inventory_transactions(id) ON DELETE RESTRICT,
 "carryingValue" DECIMAL(14,2) CHECK ("carryingValue">=0),
 "adjustmentId" TEXT UNIQUE REFERENCES stock_adjustments(id) ON DELETE RESTRICT,
 "journalEntryId" TEXT UNIQUE REFERENCES journal_entries(id) ON DELETE RESTRICT,
 "supplementaryId" TEXT UNIQUE CONSTRAINT shortage_supplement_fk REFERENCES commercial_agent_settlements(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT shortage_source_fk FOREIGN KEY ("organizationId","settlementId") REFERENCES commercial_agent_settlements("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT shortage_line_fk FOREIGN KEY ("settlementId","dispatchLineId") REFERENCES commercial_agent_settlement_lines("settlementId","dispatchLineId") ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT shortage_requester_fk FOREIGN KEY ("organizationId","requestedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT shortage_reviewer_fk FOREIGN KEY ("organizationId","reviewedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 CONSTRAINT shortage_payload CHECK (
    (quantity IS NOT NULL)=(operation IN ('RECOVER','HOLD','SALE','WRITE_OFF','CHARGE'))
    AND ("dispatchLineId" IS NOT NULL)=(quantity IS NOT NULL)
    AND ("posSessionId" IS NOT NULL)=(operation IN ('RECOVER','HOLD','SALE'))
    AND inspected=(operation IN ('RECOVER','HOLD'))
    AND (amount IS NOT NULL)=(operation IN ('SALE','REPAY','CHARGE'))
    AND ("receivableAccountId" IS NOT NULL)=(operation='CHARGE') AND acknowledged=(operation='CHARGE')
    AND ("chargeId" IS NOT NULL)=(operation='REPAY') AND ("proposedReceiptLineId" IS NOT NULL)=(operation='REPAY')),
 CONSTRAINT shortage_independent CHECK ((CASE WHEN status='PENDING' THEN
    num_nonnulls("reviewedById","reviewedAt","reviewNote","reviewEvidence")=0
    ELSE "reviewedById"<>"requestedById" AND "reviewedAt" IS NOT NULL AND btrim("reviewNote")<>'' AND btrim("reviewEvidence")<>'' END) IS TRUE),
 CONSTRAINT shortage_result CHECK (
    ("stockEventId" IS NOT NULL)=(status='APPROVED' AND quantity IS NOT NULL)
    AND ("sourceTransactionId" IS NOT NULL)=("stockEventId" IS NOT NULL)
    AND ("supplementaryId" IS NOT NULL)=(status='APPROVED' AND "posSessionId" IS NOT NULL)
    AND ("adjustmentId" IS NOT NULL)=(status='APPROVED' AND operation IN ('CHARGE','WRITE_OFF'))
    AND ("carryingValue" IS NOT NULL)=("adjustmentId" IS NOT NULL)
    AND ("journalEntryId" IS NOT NULL)=(coalesce("carryingValue",0)>0)
    AND (operation<>'CHARGE' OR status<>'APPROVED' OR "carryingValue"=amount)
    AND ("receiptLineId" IS NOT NULL)=(status='APPROVED' AND operation='REPAY')
    AND ("receiptLineId" IS NULL OR "receiptLineId"="proposedReceiptLineId"))
);
CREATE UNIQUE INDEX shortage_reference_key ON commercial_agent_shortages ("organizationId",reference);
CREATE UNIQUE INDEX shortage_pending_key ON commercial_agent_shortages ("organizationId","settlementId") WHERE status='PENDING';
CREATE INDEX shortage_source_idx ON commercial_agent_shortages ("organizationId","settlementId",status);
CREATE INDEX shortage_charge_idx ON commercial_agent_shortages ("chargeId",status);

CREATE FUNCTION validate_agent_shortage() RETURNS trigger LANGUAGE plpgsql AS $$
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
  SELECT count(*) FILTER (WHERE operation='DISPUTE') - count(*) FILTER (WHERE operation='RESUME')
    INTO disputed FROM commercial_agent_shortages WHERE "settlementId"=source.id AND status='APPROVED';
  IF (disputed=1)<>(NEW.operation='RESUME') THEN
    RAISE EXCEPTION 'Resolve the active dispute first' USING ERRCODE='23514';
  END IF;
  IF NEW.quantity IS NOT NULL THEN
    SELECT l."missingQuantity" - coalesce((SELECT sum(c.quantity) FROM commercial_agent_shortages c
      WHERE c."settlementId"=source.id AND c."dispatchLineId"=l."dispatchLineId" AND c.status='APPROVED'),0)
    INTO STRICT available FROM commercial_agent_settlement_lines l
    WHERE l."organizationId"=NEW."organizationId" AND l."settlementId"=source.id AND l."dispatchLineId"=NEW."dispatchLineId";
    IF NEW.quantity>available THEN RAISE EXCEPTION 'Missing balance exceeded' USING ERRCODE='23514'; END IF;
  ELSIF NEW.operation='REPAY' THEN
    SELECT c."carryingValue" - coalesce((SELECT sum(p.amount) FROM commercial_agent_shortages p WHERE p."chargeId"=c.id AND p.status='APPROVED'),0)
    INTO STRICT available FROM commercial_agent_shortages c WHERE c.id=NEW."chargeId" AND c."settlementId"=source.id
      AND c."organizationId"=NEW."organizationId" AND c.status='APPROVED' AND c.operation='CHARGE';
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
CREATE TRIGGER shortage_retention BEFORE INSERT OR UPDATE OR DELETE ON commercial_agent_shortages FOR EACH ROW EXECUTE FUNCTION validate_agent_shortage();

COMMIT;
