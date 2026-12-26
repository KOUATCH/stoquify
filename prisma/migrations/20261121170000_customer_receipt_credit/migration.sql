BEGIN;
CREATE TABLE customer_receipt_credits (
 id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES organizations(id), "customerId" text NOT NULL REFERENCES customers(id),
 "locationId" text NOT NULL REFERENCES locations(id), "receiptId" text NOT NULL UNIQUE REFERENCES payment_transactions(id),
 "receiptReference" text NOT NULL, currency text NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
 amount numeric(14,2) NOT NULL, "allocatedAmount" numeric(14,2) NOT NULL, "originalCredit" numeric(14,2) NOT NULL,
 "liabilityAccountId" text NOT NULL REFERENCES chart_of_accounts(id), "bankAccountId" text NOT NULL REFERENCES chart_of_accounts(id),
 "arAccountId" text NOT NULL REFERENCES chart_of_accounts(id), "providerEventId" text NOT NULL REFERENCES provider_events(id),
 allocations jsonb NOT NULL CHECK(jsonb_typeof(allocations)='array' AND jsonb_array_length(allocations) BETWEEN 1 AND 50),
 "preparedById" text NOT NULL REFERENCES users(id), reason text NOT NULL, "effectiveAt" timestamp(3) NOT NULL,
 "createdAt" timestamp(3) NOT NULL DEFAULT timezone('UTC',clock_timestamp()), UNIQUE("organizationId",id),
 CHECK("allocatedAmount">0 AND "originalCredit">0 AND "allocatedAmount"+"originalCredit"=amount),
 CHECK("arAccountId"<>"liabilityAccountId" AND "bankAccountId"<>"liabilityAccountId" AND "arAccountId"<>"bankAccountId")
);
CREATE INDEX receipt_credit_customer_site ON customer_receipt_credits("organizationId","customerId","locationId","createdAt");
CREATE TABLE customer_receipt_credit_applications (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "creditId" text NOT NULL, "documentId" text NOT NULL REFERENCES customer_receivable_documents(id),
 "documentNumber" text NOT NULL, amount numeric(14,2) NOT NULL CHECK(amount>0), "effectiveAt" timestamp(3) NOT NULL,
 "appliedById" text NOT NULL REFERENCES users(id), reason text NOT NULL,
 FOREIGN KEY("organizationId","creditId") REFERENCES customer_receipt_credits("organizationId",id),
 UNIQUE("organizationId","creditId",id)
);
CREATE TABLE customer_receipt_credit_events (
 id text PRIMARY KEY, "organizationId" text NOT NULL, "creditId" text NOT NULL, operation text NOT NULL CHECK(operation IN('PROPOSE','APPROVE','APPLY','UNDO','REVERSE')),
 "actorId" text NOT NULL REFERENCES users(id), "commandId" text NOT NULL, "commandHash" text NOT NULL CHECK("commandHash" ~ '^[0-9a-f]{64}$'),
 "effectiveAt" timestamp(3) NOT NULL, "createdAt" timestamp(3) NOT NULL DEFAULT timezone('UTC',clock_timestamp()),
 amount numeric(14,2) NOT NULL CHECK(amount>0), reason text NOT NULL, "applicationId" text, "documentId" text REFERENCES customer_receivable_documents(id),
 "journalEntryId" text UNIQUE REFERENCES journal_entries(id), "customerLedgerEntryId" text UNIQUE REFERENCES customer_ledger_entries(id),
 "settlementId" text REFERENCES customer_settlements(id),
 FOREIGN KEY("organizationId","creditId") REFERENCES customer_receipt_credits("organizationId",id),
 FOREIGN KEY("organizationId","creditId","applicationId") REFERENCES customer_receipt_credit_applications("organizationId","creditId",id),
 UNIQUE("organizationId","commandId"), UNIQUE("applicationId",operation),
 CHECK((operation IN('APPLY','UNDO'))=("applicationId" IS NOT NULL)),
 CHECK((operation IN('APPLY','UNDO'))=("documentId" IS NOT NULL)),
 CHECK((operation IN('APPLY','UNDO'))=("customerLedgerEntryId" IS NOT NULL)),
 CHECK((operation IN('APPROVE','REVERSE'))=("settlementId" IS NOT NULL)),
 CHECK((operation<>'PROPOSE')=("journalEntryId" IS NOT NULL))
);
CREATE UNIQUE INDEX receipt_credit_one_decision ON customer_receipt_credit_events("creditId",operation) WHERE operation IN('PROPOSE','APPROVE','REVERSE');
CREATE INDEX receipt_credit_dated_events ON customer_receipt_credit_events("organizationId","creditId","effectiveAt","createdAt");
CREATE FUNCTION retain_customer_receipt_credit_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Customer receipt credit evidence must be retained' USING ERRCODE='23514'; END $$;
CREATE TRIGGER retain_receipt_credit BEFORE UPDATE OR DELETE ON customer_receipt_credits FOR EACH ROW EXECUTE FUNCTION retain_customer_receipt_credit_evidence();
CREATE TRIGGER retain_credit_application BEFORE UPDATE OR DELETE ON customer_receipt_credit_applications FOR EACH ROW EXECUTE FUNCTION retain_customer_receipt_credit_evidence();
CREATE TRIGGER retain_credit_event BEFORE UPDATE OR DELETE ON customer_receipt_credit_events FOR EACH ROW EXECUTE FUNCTION retain_customer_receipt_credit_evidence();

CREATE FUNCTION validate_customer_receipt_credit_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c customer_receipt_credits%ROWTYPE; app customer_receipt_credit_applications%ROWTYPE;
 approved customer_receipt_credit_events%ROWTYPE; applied customer_receipt_credit_events%ROWTYPE;
 balance numeric; prior_at timestamp; journal journal_entries%ROWTYPE; ar numeric; bank numeric; liability numeric; total_debit numeric; total_credit numeric;
BEGIN
 SELECT * INTO STRICT c FROM customer_receipt_credits WHERE id=NEW."creditId" AND "organizationId"=NEW."organizationId" FOR UPDATE;
 IF NOT EXISTS(SELECT FROM users u WHERE u.id=NEW."actorId" AND u."organizationId"=c."organizationId") THEN
   RAISE EXCEPTION 'Receipt credit actor must belong to the tenant' USING ERRCODE='23514'; END IF;
 SELECT * INTO approved FROM customer_receipt_credit_events WHERE "creditId"=c.id AND operation='APPROVE';
 SELECT coalesce(sum(CASE operation WHEN 'APPROVE' THEN amount WHEN 'APPLY' THEN -amount WHEN 'UNDO' THEN amount WHEN 'REVERSE' THEN -amount ELSE 0 END),0),
   max("effectiveAt") INTO balance,prior_at FROM customer_receipt_credit_events WHERE "creditId"=c.id;
 IF NEW."effectiveAt"<c."effectiveAt" OR NEW."effectiveAt"<prior_at OR EXISTS(SELECT FROM customer_receipt_credit_events WHERE "creditId"=c.id AND operation='REVERSE') THEN
   RAISE EXCEPTION 'Receipt credit operation is out of sequence' USING ERRCODE='23514'; END IF;
 IF NEW.operation='PROPOSE' THEN
   IF NEW."actorId"<>c."preparedById" OR NEW.amount<>c."originalCredit" OR prior_at IS NOT NULL THEN RAISE EXCEPTION 'Invalid proposal evidence' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 SELECT * INTO STRICT journal FROM journal_entries WHERE id=NEW."journalEntryId" AND "organizationId"=c."organizationId" AND currency=c.currency AND status='POSTED' AND "entryDate"=NEW."effectiveAt";
 SELECT coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."arAccountId"),0),coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."bankAccountId"),0),
   coalesce(sum(l.debit-l.credit) FILTER (WHERE l."accountId"=c."liabilityAccountId"),0),sum(l.debit),sum(l.credit)
   INTO ar,bank,liability,total_debit,total_credit FROM journal_entry_lines l WHERE l."organizationId"=c."organizationId" AND l."journalEntryId"=journal.id AND l.currency=c.currency;
 IF total_debit IS NULL OR total_debit<>total_credit THEN RAISE EXCEPTION 'Receipt credit journal must balance' USING ERRCODE='23514'; END IF;
 IF NEW.operation='APPROVE' THEN
   IF prior_at IS NULL OR NEW."actorId"=c."preparedById" OR NEW.amount<>c."originalCredit" OR bank<>c.amount OR ar<>-c."allocatedAmount" OR liability<>-c."originalCredit" OR total_debit<>c.amount
     OR NOT EXISTS (SELECT FROM customer_settlements s JOIN payment_transactions t ON t.id=c."receiptId" AND t."organizationId"=c."organizationId"
       AND t."sourceType"='CUSTOMER_SETTLEMENT' AND t."sourceId"=s.id AND t."ledgerPostingBatchId"=s."ledgerPostingBatchId"
       WHERE s.id=NEW."settlementId" AND s."organizationId"=c."organizationId" AND s."customerId"=c."customerId" AND s.currency=c.currency
        AND s.amount=c.amount AND s."journalEntryId"=journal.id AND s.status='POSTED'
        AND (SELECT sum(a.amount) FROM customer_settlement_allocations a WHERE a."customerSettlementId"=s.id)=c."allocatedAmount")
   THEN RAISE EXCEPTION 'Independent receipt approval requires exact posted cash, AR and customer liability' USING ERRCODE='23514'; END IF;
 ELSIF approved.id IS NULL THEN RAISE EXCEPTION 'Customer credit requires original approval' USING ERRCODE='23514';
 ELSIF NEW.operation='REVERSE' THEN
   IF NEW."actorId" IN(c."preparedById",approved."actorId") OR balance<>c."originalCredit" OR NEW.amount<>balance OR NEW."settlementId"<>approved."settlementId"
    OR bank<>-c.amount OR ar<>c."allocatedAmount" OR liability<>c."originalCredit" OR total_debit<>c.amount
    OR NOT EXISTS(SELECT FROM customer_settlements s WHERE s.id=approved."settlementId" AND s.status='REVERSED' AND s."reversalJournalEntryId"=journal.id)
   THEN RAISE EXCEPTION 'Undo all active credit applications before an independent source reversal' USING ERRCODE='23514'; END IF;
 ELSE
   SELECT * INTO STRICT app FROM customer_receipt_credit_applications WHERE id=NEW."applicationId" AND "creditId"=c.id AND "organizationId"=c."organizationId";
   IF app."documentId"<>NEW."documentId" OR NEW.amount<>app.amount OR bank<>0 OR total_debit<>app.amount OR
      (NEW.operation='APPLY' AND (NEW.amount>balance OR NEW."actorId"<>app."appliedById" OR liability<>app.amount OR ar<>-app.amount)) OR
      (NEW.operation='UNDO' AND (NEW."actorId"=app."appliedById" OR liability<>-app.amount OR ar<>app.amount OR
        NOT EXISTS(SELECT FROM customer_receipt_credit_events WHERE "applicationId"=app.id AND operation='APPLY')))
   THEN RAISE EXCEPTION 'Receipt credit application must conserve the original liability and AR' USING ERRCODE='23514'; END IF;
   IF NOT EXISTS(SELECT FROM customer_ledger_entries l WHERE l.id=NEW."customerLedgerEntryId" AND l."organizationId"=c."organizationId"
      AND l."customerId"=c."customerId" AND l."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT' AND l."referenceId"=NEW."documentId"
      AND l."entryDate"=NEW."effectiveAt" AND CASE WHEN NEW.operation='APPLY' THEN l.type='PAYMENT' AND l.credit=app.amount AND l.debit=0
                                              ELSE l.type='PAYMENT_REVERSAL' AND l.debit=app.amount AND l.credit=0 END)
   THEN RAISE EXCEPTION 'Original invoice ledger evidence is required' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_credit_event BEFORE INSERT ON customer_receipt_credit_events FOR EACH ROW EXECUTE FUNCTION validate_customer_receipt_credit_event();

CREATE FUNCTION require_customer_receipt_credit_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='customer_receipt_credits' THEN
  IF NOT EXISTS(SELECT FROM customer_receipt_credit_events WHERE "creditId"=NEW.id AND operation='PROPOSE') THEN RAISE EXCEPTION 'Missing receipt credit proposal' USING ERRCODE='23514'; END IF;
 ELSIF TG_TABLE_NAME='customer_receipt_credit_applications' THEN
  IF NOT EXISTS(SELECT FROM customer_receipt_credit_events WHERE "applicationId"=NEW.id AND operation='APPLY') THEN RAISE EXCEPTION 'Missing credit application posting' USING ERRCODE='23514'; END IF;
 ELSE
  IF NOT EXISTS(SELECT FROM customer_receipt_credit_events e WHERE e."organizationId"=NEW."organizationId" AND e."settlementId"=NEW.id AND e."creditId"=NEW.metadata->>'unappliedCustomerCreditId'
    AND e.operation=CASE WHEN NEW.status='REVERSED' THEN 'REVERSE' ELSE 'APPROVE' END)
  THEN RAISE EXCEPTION 'Customer credit settlement requires its independent posting event' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_credit_proposal AFTER INSERT ON customer_receipt_credits DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_customer_receipt_credit_fact();
CREATE CONSTRAINT TRIGGER require_application_posting AFTER INSERT ON customer_receipt_credit_applications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_customer_receipt_credit_fact();
CREATE CONSTRAINT TRIGGER require_residual_settlement_event AFTER INSERT OR UPDATE ON customer_settlements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (NEW.metadata ? 'unappliedCustomerCreditId') EXECUTE FUNCTION require_customer_receipt_credit_fact();
CREATE FUNCTION qualify_customer_receipt_credit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM customers c JOIN locations l ON l.id=NEW."locationId" AND l."organizationId"=NEW."organizationId"
  JOIN users u ON u.id=NEW."preparedById" AND u."organizationId"=NEW."organizationId"
  JOIN payment_transactions t ON t.id=NEW."receiptId" AND t."organizationId"=NEW."organizationId" AND t.amount=NEW.amount AND t."currencyCode"=NEW.currency
  JOIN provider_events e ON e.id=NEW."providerEventId" AND e.id=t."providerAuthorityEventId" AND e."organizationId"=NEW."organizationId"
    AND e."providerAccountId"=t."providerAccountId" AND e.amount=NEW.amount AND e."currencyCode"=NEW.currency AND e."signatureValid" AND e.status='PROCESSED'
  JOIN provider_accounts b ON b.id=t."providerAccountId" AND b."organizationId"=NEW."organizationId" AND b."settlementLedgerAccountId"=NEW."bankAccountId"
  JOIN chart_of_accounts li ON li.id=NEW."liabilityAccountId" AND li."organizationId"=NEW."organizationId" AND li."mappingKey"='CUSTOMER_UNAPPLIED_CREDIT'
    AND li.currency=NEW.currency AND li.type='LIABILITY' AND li."normalBalance"='CREDIT' AND li."isActive" AND li."deletedAt" IS NULL
  JOIN chart_of_accounts ar ON ar.id=NEW."arAccountId" AND ar."organizationId"=NEW."organizationId" AND ar."mappingKey"='ACCOUNTS_RECEIVABLE' AND ar.currency=NEW.currency
  WHERE c.id=NEW."customerId" AND c."organizationId"=NEW."organizationId" AND t.direction='INBOUND' AND t.state IN('CONFIRMED','SETTLED')
    AND t."sourceId" IS NULL AND t."sourceType" IS NULL AND t."ledgerPostingBatchId" IS NULL AND t."legacyPaymentId" IS NULL)
 OR NOT (SELECT count(d.id)=jsonb_array_length(NEW.allocations) AND count(DISTINCT d.id)=count(d.id)
    AND bool_and(a.amount>0) AND sum(a.amount)=NEW."allocatedAmount" FROM jsonb_to_recordset(NEW.allocations) a("documentId" text,"documentNumber" text,amount numeric)
    LEFT JOIN customer_receivable_documents d ON d.id=a."documentId" AND d."organizationId"=NEW."organizationId" AND d."customerId"=NEW."customerId"
    AND d.currency=NEW.currency AND d."documentNumber"=a."documentNumber" AND EXISTS(SELECT FROM sales_orders so WHERE so.id=d."sourceSalesOrderId"
      AND so."organizationId"=NEW."organizationId" AND so."locationId"=NEW."locationId"))
 THEN RAISE EXCEPTION 'Receipt credit must match native tenant, bank receipt, exact currency and original invoices at one site' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER qualify_receipt_credit BEFORE INSERT ON customer_receipt_credits FOR EACH ROW EXECUTE FUNCTION qualify_customer_receipt_credit();
CREATE FUNCTION preserve_customer_receipt_credit_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (OLD.metadata->>'unappliedCustomerCreditId') IS DISTINCT FROM (NEW.metadata->>'unappliedCustomerCreditId') THEN
 RAISE EXCEPTION 'Original remittance credit identity must be retained' USING ERRCODE='23514'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER preserve_credit_origin BEFORE UPDATE OF metadata ON customer_settlements FOR EACH ROW
 WHEN(OLD.metadata ? 'unappliedCustomerCreditId') EXECUTE FUNCTION preserve_customer_receipt_credit_origin();
COMMIT;
