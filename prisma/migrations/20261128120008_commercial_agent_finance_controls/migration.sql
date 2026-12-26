ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'COMMERCIAL_AGENT_CONTROL';

CREATE TABLE commercial_agent_finance_controls (
 id TEXT PRIMARY KEY, "organizationId" TEXT NOT NULL,
 "salePostingId" TEXT REFERENCES commercial_agent_sale_postings(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 "statementId" TEXT REFERENCES commercial_agent_commission_statements(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 revision INTEGER NOT NULL CHECK (revision > 0),
 reference TEXT NOT NULL CHECK (reference=upper(btrim(reference)) AND reference <> ''),
 operation TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
 version TEXT NOT NULL, "payloadHash" TEXT NOT NULL CHECK ("payloadHash" ~ '^[0-9a-f]{64}$'),
 fields JSONB NOT NULL CHECK (jsonb_typeof(fields)='object'), proof JSONB,
 gross DECIMAL(14,2), tax DECIMAL(14,2), amount DECIMAL(14,2) CHECK (amount>=0),
 "allocationId" TEXT REFERENCES commercial_agent_deposit_allocations(id) ON DELETE RESTRICT,
 "previousId" TEXT REFERENCES commercial_agent_finance_controls(id) ON DELETE RESTRICT,
 "paymentReference" TEXT CHECK ("paymentReference"=upper(btrim("paymentReference")) AND "paymentReference"<>''),
 reason TEXT NOT NULL CHECK (btrim(reason)<>''), "evidenceReference" TEXT NOT NULL CHECK (btrim("evidenceReference")<>''),
 "requestedById" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "reviewedById" TEXT, "reviewedAt" TIMESTAMP(3), "reviewNote" TEXT, "reviewEvidence" TEXT,
 "journalEntryId" TEXT UNIQUE REFERENCES journal_entries(id) ON DELETE RESTRICT,
 "secondJournalId" TEXT UNIQUE REFERENCES journal_entries(id) ON DELETE RESTRICT,
 FOREIGN KEY ("organizationId","requestedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT,
 FOREIGN KEY ("organizationId","reviewedById") REFERENCES users("organizationId",id) ON DELETE RESTRICT,
 CHECK (num_nonnulls("salePostingId","statementId")=1 AND
    (("salePostingId" IS NOT NULL AND operation IN ('CORRECT_SALE','REVERSE_SALE','REVERSE_DEPOSIT'))
    OR ("statementId" IS NOT NULL AND operation IN ('REVISE','ACCRUE','PAY','REVERSE_PAYMENT','REVERSE_ACCRUAL')))),
 CHECK ((operation='REVERSE_DEPOSIT')=("allocationId" IS NOT NULL)
    AND (operation IN ('REVERSE_PAYMENT','REVERSE_ACCRUAL'))=("previousId" IS NOT NULL)
    AND (operation='PAY')=("paymentReference" IS NOT NULL)
    AND (operation='REVISE')=(proof IS NOT NULL)),
 CHECK (CASE WHEN operation IN ('REVERSE_SALE','CORRECT_SALE') THEN
      gross IS NOT NULL AND tax IS NOT NULL AND gross>=tax AND tax>=0 AND ((operation='REVERSE_SALE')=(gross=0))
      ELSE gross IS NULL AND tax IS NULL AND amount IS NOT NULL AND (operation='REVISE' OR amount>0) END),
 CHECK (CASE WHEN status='PENDING' THEN num_nonnulls("reviewedById","reviewedAt","reviewNote","reviewEvidence")=0
    ELSE "reviewedById" IS NOT NULL AND "reviewedById"<>"requestedById" AND "reviewedAt" IS NOT NULL
    AND coalesce(btrim("reviewNote"),'')<>'' AND coalesce(btrim("reviewEvidence"),'')<>'' END),
 CHECK (CASE WHEN status<>'APPROVED' OR operation='REVISE' THEN num_nonnulls("journalEntryId","secondJournalId")=0
    WHEN operation='REVERSE_DEPOSIT' THEN "journalEntryId" IS NOT NULL AND "secondJournalId" IS NOT NULL
    WHEN operation IN ('CORRECT_SALE','REVERSE_SALE') THEN "journalEntryId" IS NOT NULL
    ELSE "journalEntryId" IS NOT NULL AND "secondJournalId" IS NULL END)
);
CREATE UNIQUE INDEX agent_control_ref ON commercial_agent_finance_controls ("organizationId",reference);
CREATE UNIQUE INDEX agent_control_sale_version ON commercial_agent_finance_controls ("salePostingId",revision);
CREATE UNIQUE INDEX agent_control_statement_version ON commercial_agent_finance_controls ("statementId",revision);
CREATE INDEX agent_control_status ON commercial_agent_finance_controls ("organizationId",status);
CREATE UNIQUE INDEX agent_control_sale_pending ON commercial_agent_finance_controls ("salePostingId") WHERE status='PENDING';
CREATE UNIQUE INDEX agent_control_statement_pending ON commercial_agent_finance_controls ("statementId") WHERE status='PENDING';
CREATE UNIQUE INDEX agent_control_payment ON commercial_agent_finance_controls ("organizationId","paymentReference") WHERE status<>'REJECTED';
CREATE UNIQUE INDEX agent_control_alloc ON commercial_agent_finance_controls ("allocationId") WHERE status='APPROVED';
CREATE UNIQUE INDEX agent_control_reversal ON commercial_agent_finance_controls ("previousId") WHERE status='APPROVED';

CREATE FUNCTION retain_agent_finance_control() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entries INTEGER;
  decision_columns TEXT[] := ARRAY['status','reviewedById','reviewedAt','reviewNote','reviewEvidence','journalEntryId','secondJournalId'];
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='INSERT' AND NEW.status<>'PENDING') OR
    (TG_OP='UPDATE' AND (OLD.status<>'PENDING' OR NEW.status='PENDING' OR
      (to_jsonb(NEW)-decision_columns) IS DISTINCT FROM (to_jsonb(OLD)-decision_columns))) THEN
    RAISE EXCEPTION 'Retained finance evidence is immutable' USING ERRCODE='23514';
  END IF;
  IF (NEW."salePostingId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commercial_agent_sale_postings
      WHERE id=NEW."salePostingId" AND "organizationId"=NEW."organizationId")) OR
    (NEW."statementId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commercial_agent_commission_statements
      WHERE id=NEW."statementId" AND "organizationId"=NEW."organizationId")) OR
    (NEW."allocationId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commercial_agent_deposit_allocations
      WHERE id=NEW."allocationId" AND "salePostingId"=NEW."salePostingId" AND "organizationId"=NEW."organizationId" AND amount=NEW.amount)) OR
    (NEW."previousId" IS NOT NULL AND NOT EXISTS(SELECT 1 FROM commercial_agent_finance_controls
      WHERE id=NEW."previousId" AND status='APPROVED' AND "statementId"=NEW."statementId" AND amount=NEW.amount
      AND operation=CASE WHEN NEW.operation='REVERSE_PAYMENT' THEN 'PAY' ELSE 'ACCRUE' END)) THEN
    RAISE EXCEPTION 'Invalid finance control source' USING ERRCODE='23514';
  END IF;
  IF NEW.status='APPROVED' THEN
    SELECT count(*) INTO entries FROM journal_entries j JOIN ledger_posting_batches b ON j."postingBatchId"=b.id
      WHERE j.id IN (NEW."journalEntryId",NEW."secondJournalId") AND j."organizationId"=NEW."organizationId"
      AND b."organizationId"=j."organizationId" AND j.status='POSTED' AND b.status='POSTED' AND j."postedById"=NEW."reviewedById"
      AND j."sourceType"::text='COMMERCIAL_AGENT_CONTROL' AND j."sourceType"=b."sourceType"
      AND j."sourceId"=b."sourceId" AND starts_with(j."sourceId",NEW.id||':');
    IF entries<>num_nonnulls(NEW."journalEntryId",NEW."secondJournalId") THEN
      RAISE EXCEPTION 'Invalid finance journal proof' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_control_retention BEFORE INSERT OR UPDATE OR DELETE ON commercial_agent_finance_controls
FOR EACH ROW EXECUTE FUNCTION retain_agent_finance_control();
