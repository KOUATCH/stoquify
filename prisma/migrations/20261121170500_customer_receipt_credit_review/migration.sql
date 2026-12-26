BEGIN;

-- A decision can release a proposal while preserving its original bank receipt, amounts and actor.
ALTER TABLE customer_receipt_credits DROP CONSTRAINT "customer_receipt_credits_receiptId_key";
CREATE INDEX receipt_credit_source_history ON customer_receipt_credits ("receiptId","createdAt",id);
CREATE TABLE customer_receipt_credit_reviews (
 "receiptId" text PRIMARY KEY REFERENCES payment_transactions(id),
 "creditId" text UNIQUE REFERENCES customer_receipt_credits(id)
);
INSERT INTO customer_receipt_credit_reviews ("receiptId","creditId")
SELECT "receiptId",id FROM customer_receipt_credits;

DO $migration$
DECLARE opatt smallint; opname name; journalname name;
BEGIN
 SELECT attnum INTO STRICT opatt FROM pg_attribute WHERE attrelid='customer_receipt_credit_events'::regclass AND attname='operation';
 SELECT conname INTO STRICT opname FROM pg_constraint WHERE conrelid='customer_receipt_credit_events'::regclass AND contype='c' AND conkey=ARRAY[opatt];
 SELECT conname INTO STRICT journalname FROM pg_constraint WHERE conrelid='customer_receipt_credit_events'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%journalEntryId%';
 EXECUTE format('ALTER TABLE customer_receipt_credit_events DROP CONSTRAINT %I, DROP CONSTRAINT %I',opname,journalname);
END $migration$;
ALTER TABLE customer_receipt_credit_events
 ADD CONSTRAINT receipt_credit_operation CHECK (operation IN ('PROPOSE','APPROVE','DECLINE','APPLY','UNDO','REVERSE')),
 ADD CONSTRAINT receipt_credit_journal_required CHECK ((operation NOT IN ('PROPOSE','DECLINE'))=("journalEntryId" IS NOT NULL));
CREATE UNIQUE INDEX receipt_credit_one_review ON customer_receipt_credit_events ("creditId") WHERE operation IN ('DECLINE','APPROVE');
CREATE INDEX receipt_credit_invoice_changes ON customer_receipt_credit_events ("organizationId","documentId","effectiveAt","createdAt") WHERE operation IN ('APPLY','UNDO');

-- Use PostgreSQL's unique-key lock for competing proposals and older settlement writers,
-- including a writer whose transaction began before the proposal committed.
CREATE FUNCTION reserve_customer_receipt_review() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
 PERFORM id FROM payment_transactions WHERE id=NEW."receiptId" AND "organizationId"=NEW."organizationId" AND "sourceId" IS NULL AND "sourceType" IS NULL AND "ledgerPostingBatchId" IS NULL AND "legacyPaymentId" IS NULL FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'The confirmed receipt has already been claimed' USING ERRCODE='23514'; END IF;
 INSERT INTO customer_receipt_credit_reviews ("receiptId","creditId") VALUES (NEW."receiptId",NEW.id);
 RETURN NEW;
END $body$;
CREATE TRIGGER reserve_receipt_credit_review AFTER INSERT ON customer_receipt_credits FOR EACH ROW EXECUTE FUNCTION reserve_customer_receipt_review();

CREATE FUNCTION protect_reviewed_receipt_claim() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE active_credit text;
BEGIN
 INSERT INTO customer_receipt_credit_reviews ("receiptId","creditId") VALUES (NEW.id,NULL)
 ON CONFLICT ("receiptId") DO UPDATE SET "receiptId"=EXCLUDED."receiptId" RETURNING "creditId" INTO active_credit;
 IF active_credit IS NULL THEN
   DELETE FROM customer_receipt_credit_reviews WHERE "receiptId"=NEW.id AND "creditId" IS NULL;
 ELSIF NOT EXISTS (
   SELECT FROM customer_settlements s JOIN customer_receipt_credits c ON c.id=active_credit AND c."receiptId"=NEW.id AND c."organizationId"=NEW."organizationId"
   WHERE NEW."sourceType"='CUSTOMER_SETTLEMENT' AND s.id=NEW."sourceId" AND s."organizationId"=c."organizationId" AND s."customerId"=c."customerId"
    AND s.metadata->>'unappliedCustomerCreditId'=c.id AND s.currency=c.currency AND s.amount=c.amount
 ) THEN RAISE EXCEPTION 'This bank receipt has a customer credit proposal awaiting independent Finance review' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $body$;
CREATE TRIGGER protect_reviewed_receipt_claim BEFORE UPDATE OF "sourceId","sourceType","ledgerPostingBatchId","legacyPaymentId" ON payment_transactions FOR EACH ROW
 WHEN(OLD.direction='INBOUND' AND OLD."sourceId" IS NULL AND OLD."sourceType" IS NULL AND OLD."ledgerPostingBatchId" IS NULL AND OLD."legacyPaymentId" IS NULL
 AND (NEW."sourceId" IS NOT NULL OR NEW."sourceType" IS NOT NULL OR NEW."ledgerPostingBatchId" IS NOT NULL OR NEW."legacyPaymentId" IS NOT NULL))
 EXECUTE FUNCTION protect_reviewed_receipt_claim();

DROP TRIGGER validate_credit_event ON customer_receipt_credit_events;
CREATE TRIGGER validate_credit_event BEFORE INSERT ON customer_receipt_credit_events FOR EACH ROW WHEN(NEW.operation<>'DECLINE') EXECUTE FUNCTION validate_customer_receipt_credit_event();
CREATE FUNCTION validate_customer_credit_review_decision() RETURNS trigger LANGUAGE plpgsql AS $body$
DECLARE c customer_receipt_credits%ROWTYPE;
BEGIN
 SELECT * INTO STRICT c FROM customer_receipt_credits WHERE id=NEW."creditId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
 IF EXISTS (SELECT FROM customer_receipt_credit_events WHERE "creditId"=c.id AND operation='DECLINE') THEN
   RAISE EXCEPTION 'The original customer credit proposal was declined' USING ERRCODE='23514';
 END IF;
 IF NEW.operation='DECLINE' THEN
   IF NEW."actorId"=c."preparedById" OR length(trim(NEW.reason)) NOT BETWEEN 3 AND 500 OR NEW.amount<>c."originalCredit" OR NEW."effectiveAt"<c."effectiveAt"
    OR NOT EXISTS (SELECT FROM users WHERE id=NEW."actorId" AND "organizationId"=c."organizationId")
    OR NOT EXISTS (SELECT FROM customer_receipt_credit_events WHERE "creditId"=c.id AND operation='PROPOSE')
    OR EXISTS (SELECT FROM customer_receipt_credit_events WHERE "creditId"=c.id AND operation='APPROVE')
   THEN RAISE EXCEPTION 'An independent reviewer can decline only an unposted proposal' USING ERRCODE='23514'; END IF;
   DELETE FROM customer_receipt_credit_reviews WHERE "receiptId"=c."receiptId" AND "creditId"=c.id;
   IF NOT FOUND THEN RAISE EXCEPTION 'The proposal review identity is missing' USING ERRCODE='23514'; END IF;
 ELSIF NEW.operation='APPROVE' AND EXISTS(
   SELECT FROM (
    (SELECT x."documentId",x.amount FROM jsonb_to_recordset(c.allocations) x("documentId" text,amount numeric)
     EXCEPT ALL SELECT a."customerReceivableDocumentId",a.amount FROM customer_settlement_allocations a WHERE a."customerSettlementId"=NEW."settlementId")
    UNION ALL
    (SELECT a."customerReceivableDocumentId",a.amount FROM customer_settlement_allocations a WHERE a."customerSettlementId"=NEW."settlementId"
     EXCEPT ALL SELECT x."documentId",x.amount FROM jsonb_to_recordset(c.allocations) x("documentId" text,amount numeric))
   ) mismatched
 ) THEN RAISE EXCEPTION 'Receipt allocations must match each reviewed original invoice and amount' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $body$;
CREATE TRIGGER validate_credit_review_decision BEFORE INSERT ON customer_receipt_credit_events FOR EACH ROW EXECUTE FUNCTION validate_customer_credit_review_decision();
COMMIT;
