BEGIN;
CREATE TABLE delivery_customer_returns (
  id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES organizations(id), "salesOrderId" text NOT NULL REFERENCES sales_orders(id),
  "locationId" text NOT NULL REFERENCES locations(id), "billingOutcomeId" text NOT NULL REFERENCES delivery_billing_outcomes(id),
  "billingLineId" text NOT NULL REFERENCES delivery_billing_lines(id), "shipmentLineId" text NOT NULL REFERENCES delivery_shipment_invoice_lines("shipmentLineId"),
  "receivableDocumentId" text NOT NULL REFERENCES customer_receivable_documents(id), "inventoryTransactionId" text NOT NULL REFERENCES inventory_transactions(id),
  "proofId" text NOT NULL REFERENCES delivery_shipment_proofs(id), "receivedById" text NOT NULL REFERENCES users(id),
  "commandId" text NOT NULL, "commandHash" varchar(64) NOT NULL CHECK ("commandHash" ~ '^[a-f0-9]{64}$'),
  quantity numeric(12,3) NOT NULL CHECK (quantity>0), "stockCost" numeric(14,2) NOT NULL CHECK ("stockCost">=0),
  "merchandiseNet" numeric(14,2), "merchandiseTax" numeric(14,2), "retainedFreight" numeric(14,2), "retainedFreightTax" numeric(14,2),
  CHECK (num_nonnulls("merchandiseNet","merchandiseTax","retainedFreight","retainedFreightTax") IN (0,4)),
  "previouslyReturned" numeric(12,3) NOT NULL CHECK ("previouslyReturned">=0),
  "inspectionReference" text NOT NULL CHECK(length(btrim("inspectionReference")) BETWEEN 1 AND 191),
  disposition text NOT NULL CHECK(disposition IN ('RESTOCK','HOLD')),
  "receivedAt" timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE ("organizationId","commandId"), UNIQUE ("organizationId",id)
);
CREATE INDEX delivery_customer_returns_origin_idx ON delivery_customer_returns("organizationId","shipmentLineId");
CREATE TABLE delivery_customer_return_receipts (
 "returnId" text PRIMARY KEY REFERENCES delivery_customer_returns(id), "organizationId" text NOT NULL REFERENCES organizations(id),
 "stockMovementId" text NOT NULL UNIQUE REFERENCES inventory_transactions(id), "issueReversalJournalId" text UNIQUE REFERENCES journal_entries(id)
);
CREATE TABLE delivery_customer_return_credits (
 id text PRIMARY KEY, "organizationId" text NOT NULL REFERENCES organizations(id), "returnId" text UNIQUE NOT NULL REFERENCES delivery_customer_returns(id),
 "receivableDocumentId" text NOT NULL REFERENCES customer_receivable_documents(id), "commandId" text NOT NULL,
 "commandHash" varchar(64) NOT NULL CHECK ("commandHash" ~ '^[a-f0-9]{64}$'),
 quantity numeric(12,3) NOT NULL CHECK(quantity>0), "merchandiseNet" numeric(14,2) NOT NULL CHECK("merchandiseNet">=0),
 "merchandiseTax" numeric(14,2) NOT NULL CHECK ("merchandiseTax">=0),
 freight numeric(14,2) NOT NULL CHECK(freight=0), "freightTax" numeric(14,2) NOT NULL CHECK("freightTax"=0),
 amount numeric(14,2) NOT NULL CHECK(amount>0 AND amount="merchandiseNet"+"merchandiseTax"),
 currency varchar(3) NOT NULL, "effectiveAt" timestamptz(3) NOT NULL, "approvedAt" timestamptz(3) NOT NULL DEFAULT now(),
 "approvedById" text NOT NULL REFERENCES users(id), "journalEntryId" text NOT NULL UNIQUE REFERENCES journal_entries(id),
 "ledgerPostingBatchId" text NOT NULL UNIQUE REFERENCES ledger_posting_batches(id),
 "customerLedgerEntryId" text NOT NULL UNIQUE REFERENCES customer_ledger_entries(id),
 "businessEventId" text NOT NULL UNIQUE REFERENCES business_events(id), "evidenceHash" varchar(64) NOT NULL CHECK("evidenceHash" ~ '^[a-f0-9]{64}$'),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 500), UNIQUE ("organizationId","commandId")
);
CREATE FUNCTION check_delivery_customer_return_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior numeric; priorcost numeric; accepted numeric; basis numeric;
BEGIN
 PERFORM 1 FROM sales_orders WHERE id=NEW."salesOrderId" AND "organizationId"=NEW."organizationId" AND "locationId"=NEW."locationId" FOR UPDATE;
 SELECT a."acceptedQuantity",a."acceptedCost" INTO accepted,basis
   FROM delivery_shipment_invoice_lines a JOIN delivery_billing_lines l ON l.id=a."billingLineId" AND l."organizationId"=a."organizationId"
   JOIN delivery_billing_outcomes b ON b.id=l."billingOutcomeId" AND b."organizationId"=a."organizationId" AND b.status='POSTED'
   JOIN delivery_invoice_origins o ON o."billingOutcomeId"=b.id AND o."organizationId"=b."organizationId" AND o."salesOrderId"=b."salesOrderId"
   JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=a."shipmentLineId" AND p."acceptedQuantity"=a."acceptedQuantity" AND p."acceptedCost"=a."acceptedCost"
   JOIN delivery_shipment_lines s ON s.id=p."shipmentLineId" AND s."shipmentId"=p."shipmentId" AND s."salesOrderLineId"=l."salesOrderLineId" AND s."itemId"=l."itemId"
   JOIN delivery_shipments sh ON sh.id=s."shipmentId" AND sh."organizationId"=b."organizationId" AND sh."salesOrderId"=b."salesOrderId"
   WHERE a."organizationId"=NEW."organizationId" AND b."salesOrderId"=NEW."salesOrderId" AND sh."locationId"=NEW."locationId"
   AND p."proofId"=NEW."proofId" AND b."invoiceSourceKey"='delivery-proof:'||p."proofId"
   AND l.id=NEW."billingLineId" AND b.id=NEW."billingOutcomeId" AND a."shipmentLineId"=NEW."shipmentLineId"
   AND o."receivableDocumentId"=NEW."receivableDocumentId" AND s."inventoryTransactionId"=NEW."inventoryTransactionId" FOR UPDATE OF a;
 SELECT coalesce(sum(quantity),0),coalesce(sum("stockCost"),0) INTO prior,priorcost FROM delivery_customer_returns
   WHERE "organizationId"=NEW."organizationId" AND "shipmentLineId"=NEW."shipmentLineId";
 IF accepted IS NULL OR NEW."previouslyReturned"<>prior OR prior+NEW.quantity>accepted OR
   NEW."stockCost"<>round(basis*(prior+NEW.quantity)/accepted,2)-priorcost OR
   NOT EXISTS(SELECT FROM users WHERE id=NEW."receivedById" AND "organizationId"=NEW."organizationId") THEN
   RAISE EXCEPTION 'Customer return requires original accepted and invoiced custody, quantity and cost' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER require_billed_origin BEFORE INSERT ON delivery_customer_returns FOR EACH ROW EXECUTE FUNCTION check_delivery_customer_return_source();
CREATE FUNCTION check_delivery_customer_return_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM delivery_customer_returns r JOIN delivery_shipment_lines s ON s.id=r."shipmentLineId"
   JOIN inventory_transactions m ON m.id=NEW."stockMovementId" AND m."organizationId"=r."organizationId" AND m."locationId"=r."locationId" AND m."itemId"=s."itemId"
   JOIN inventory_transactions original ON original.id=r."inventoryTransactionId"
   LEFT JOIN journal_entries j ON j.id=NEW."issueReversalJournalId" AND j."organizationId"=r."organizationId" AND j."sourceId"=r.id
     AND j."sourceType"='DELIVERY_GOODS_ISSUE' AND j."postingPurpose"='REVERSAL' AND j.status='POSTED'
   WHERE r.id=NEW."returnId" AND r."organizationId"=NEW."organizationId" AND r.disposition='RESTOCK' AND m.type='SALES_RETURN' AND m.quantity=r.quantity
   AND m."totalCost"=r."stockCost" AND m."referenceId"=s."salesOrderLineId" AND m."referenceNumber"=r.id
   AND (m."batchNumber",m."expiryDate",m."serialNumbers") IS NOT DISTINCT FROM (original."batchNumber",original."expiryDate",original."serialNumbers")
   AND (r."stockCost"=0 AND NEW."issueReversalJournalId" IS NULL OR j.id IS NOT NULL)) THEN
   RAISE EXCEPTION 'Restock must reconcile to its original stock movement, carrying value and journal' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER require_restock_origin BEFORE INSERT ON delivery_customer_return_receipts FOR EACH ROW EXECUTE FUNCTION check_delivery_customer_return_receipt();
CREATE FUNCTION finish_delivery_customer_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.disposition='RESTOCK' AND NOT EXISTS(SELECT FROM delivery_customer_return_receipts WHERE "returnId"=NEW.id) THEN
   RAISE EXCEPTION 'A restocked customer return must retain its stock and accounting evidence' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_restock_completion AFTER INSERT ON delivery_customer_returns DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION finish_delivery_customer_return();
CREATE FUNCTION check_item_only_customer_return_credit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM delivery_customer_returns r JOIN delivery_customer_return_receipts rr ON rr."returnId"=r.id
   JOIN delivery_billing_outcomes b ON b.id=r."billingOutcomeId" JOIN journal_entries original ON original.id=b."journalEntryId"
   JOIN accounting_periods closed ON closed.id=original."periodId" AND closed."organizationId"=r."organizationId" AND closed.status='CLOSED'
   JOIN journal_entries j ON j.id=NEW."journalEntryId" AND j."organizationId"=r."organizationId" AND j."postingBatchId"=NEW."ledgerPostingBatchId" AND j."sourceId"=NEW.id
     AND j."sourceType"='DELIVERY_INVOICE' AND j."postingPurpose"='ADJUSTMENT' AND j.status='POSTED' AND j.currency=NEW.currency
   JOIN accounting_periods open ON open.id=j."periodId" AND open."organizationId"=r."organizationId" AND open.status='OPEN' AND open."startDate">closed."endDate"
   JOIN customer_ledger_entries cl ON cl.id=NEW."customerLedgerEntryId" AND cl."organizationId"=r."organizationId" AND cl.type='CREDIT_NOTE'
     AND cl."referenceType"='CUSTOMER_RECEIVABLE_DOCUMENT' AND cl."referenceId"=NEW."receivableDocumentId" AND cl.debit=0 AND cl.credit=NEW.amount
   JOIN business_events ev ON ev.id=NEW."businessEventId" AND ev."organizationId"=r."organizationId" AND ev."actorId"=NEW."approvedById"
     AND ev."eventType"='delivery.return.credit_posted' AND ev."sourceType"='DELIVERY_INVOICE' AND ev."sourceId"=NEW.id AND ev."documentHash"=NEW."evidenceHash"
   WHERE r.id=NEW."returnId" AND NEW."organizationId"=r."organizationId" AND NEW."receivableDocumentId"=r."receivableDocumentId"
     AND NEW.quantity=r.quantity AND NEW."merchandiseNet"=r."merchandiseNet" AND NEW."merchandiseTax"=r."merchandiseTax" AND r."receivedById"<>NEW."approvedById" AND b.currency=NEW.currency
     AND j."entryDate"=(NEW."effectiveAt" AT TIME ZONE 'UTC') AND (NEW."effectiveAt" AT TIME ZONE 'UTC')::date>=(r."receivedAt" AT TIME ZONE 'UTC')::date) THEN
   RAISE EXCEPTION 'Customer credit requires independent approval, an original closed period and a later open-period item-only posting' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER require_credit_origin BEFORE INSERT ON delivery_customer_return_credits FOR EACH ROW EXECUTE FUNCTION check_item_only_customer_return_credit();
CREATE TRIGGER immutable_return BEFORE UPDATE OR DELETE ON delivery_customer_returns FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE TRIGGER immutable_receipt BEFORE UPDATE OR DELETE ON delivery_customer_return_receipts FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
CREATE TRIGGER immutable_credit BEFORE UPDATE OR DELETE ON delivery_customer_return_credits FOR EACH ROW EXECUTE FUNCTION immutable_delivery_charge_evidence();
COMMIT;
