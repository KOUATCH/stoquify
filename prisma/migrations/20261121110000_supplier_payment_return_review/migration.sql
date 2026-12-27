BEGIN;

CREATE TABLE supplier_payment_return_reviews (
  id TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "paymentId" TEXT NOT NULL UNIQUE REFERENCES supplier_payments(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  "providerAccountId" TEXT NOT NULL,
  "originalDebitLineId" TEXT NOT NULL UNIQUE REFERENCES statement_lines(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  "statementLineId" TEXT NOT NULL UNIQUE REFERENCES statement_lines(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  "returnTransactionId" TEXT NOT NULL CHECK (length(trim("returnTransactionId"))>0),
  "originalReceiptId" TEXT NOT NULL REFERENCES business_events(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  "actorId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL CHECK (length("requestHash")=64),
  "reviewRevision" TEXT NOT NULL CHECK (length("reviewRevision")=64),
  "recordedAt" TIMESTAMPTZ(3) NOT NULL,
  evidence JSONB NOT NULL,
  review JSONB NOT NULL,
  CONSTRAINT supplier_return_provider_fk FOREIGN KEY ("organizationId","providerAccountId") REFERENCES provider_accounts("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT supplier_return_actor_fk FOREIGN KEY ("organizationId","actorId") REFERENCES users("organizationId",id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT supplier_return_request_key UNIQUE ("organizationId","requestId"),
  CONSTRAINT supplier_return_bank_key UNIQUE ("organizationId","providerAccountId","returnTransactionId"),
  CHECK ("statementLineId"<>"originalDebitLineId"),
  CHECK (review ?& ARRAY['id','status','paymentId','statementLineId','originalDebitLineId','originalReceiptId','actorId','allocations']
    AND review->>'status'='FINANCE_REVIEW' AND review->>'id'=id AND review->>'paymentId'="paymentId"
    AND review->>'statementLineId'="statementLineId" AND review->>'originalDebitLineId'="originalDebitLineId"
    AND review->>'originalReceiptId'="originalReceiptId" AND review->>'actorId'="actorId"
    AND jsonb_typeof(review->'allocations')='array' AND jsonb_array_length(review->'allocations')>0)
);
CREATE INDEX supplier_return_queue_idx ON supplier_payment_return_reviews ("organizationId","recordedAt" DESC,id DESC);

CREATE FUNCTION verify_supplier_payment_return_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'A supplier return Finance review is retained evidence' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM supplier_payments p
      JOIN statement_lines c ON c.id=NEW."statementLineId" AND c."organizationId"=p."organizationId"
      JOIN statement_files f ON f.id=c."statementFileId" AND f."organizationId"=p."organizationId" AND f."providerAccountId"=c."providerAccountId"
      JOIN statement_lines d ON d.id=NEW."originalDebitLineId" AND d."organizationId"=p."organizationId" AND d."providerAccountId"=c."providerAccountId"
      JOIN business_events e ON e.id=NEW."originalReceiptId" AND e."organizationId"=p."organizationId" AND e."sourceId"=p.id
    WHERE p.id=NEW."paymentId" AND p."organizationId"=NEW."organizationId" AND p.method='BANK_TRANSFER'
      AND c."providerAccountId"=NEW."providerAccountId" AND c."providerTransactionId"=NEW."returnTransactionId"
      AND c.direction='CREDIT' AND d.direction='DEBIT' AND d.status='MATCHED' AND c.status='UNMATCHED'
      AND c.amount=p.amount AND d.amount=p.amount AND c."currencyCode"=p.currency AND d."currencyCode"=p.currency
      AND c."occurredAt">=d."occurredAt" AND c."providerTransactionId" IS DISTINCT FROM d."providerTransactionId"
      AND f."sourceType"='BANK_STATEMENT' AND f.status IN ('IMPORTED','PROCESSED') AND c."archivedAt" IS NULL AND f."archivedAt" IS NULL
      AND (c.metadata#>>'{bankReturn,originalProviderTransactionId}' IS NOT NULL OR c.metadata#>>'{bankReturn,originalProviderReference}' IS NOT NULL)
      AND (c.metadata#>>'{bankReturn,originalProviderTransactionId}' IS NULL OR c.metadata#>>'{bankReturn,originalProviderTransactionId}'=d."providerTransactionId")
      AND (c.metadata#>>'{bankReturn,originalProviderReference}' IS NULL OR c.metadata#>>'{bankReturn,originalProviderReference}'=d."providerReference")
      AND e."eventType"='supplier.payment.reconciliation_reviewed' AND e.status='APPLIED' AND e.payload->>'status'='RECONCILED'
      AND e.payload#>>'{draft,evidence,statementLineId}'=d.id
      AND NOT EXISTS (SELECT 1 FROM match_records m WHERE m."statementLineId"=c.id AND m.status IN ('PROPOSED','AUTO_MATCHED','APPROVED','CORRECTED'))
  ) THEN RAISE EXCEPTION 'Verified original debit and attributable return credit are required' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER supplier_return_review_guard BEFORE INSERT OR UPDATE OR DELETE ON supplier_payment_return_reviews
FOR EACH ROW EXECUTE FUNCTION verify_supplier_payment_return_review();

-- Older reconciliation writers must never consume a marked incoming bank return as an ordinary cash match.
CREATE FUNCTION guard_bank_return_match() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM statement_lines l JOIN statement_files f ON f.id=l."statementFileId"
    WHERE l.id=NEW."statementLineId" AND l.direction='CREDIT' AND f."sourceType"='BANK_STATEMENT'
    AND jsonb_typeof(l.metadata->'bankReturn')='object') OR
    EXISTS (SELECT 1 FROM supplier_payment_return_reviews r WHERE r."statementLineId"=NEW."statementLineId")
    THEN RAISE EXCEPTION 'An incoming bank return requires Finance review' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER supplier_bank_return_match_guard BEFORE INSERT OR UPDATE OF "statementLineId",status ON match_records
FOR EACH ROW WHEN (NEW."statementLineId" IS NOT NULL AND NEW.status IN ('PROPOSED','AUTO_MATCHED','APPROVED','CORRECTED'))
EXECUTE FUNCTION guard_bank_return_match();

COMMIT;
