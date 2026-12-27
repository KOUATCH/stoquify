BEGIN;
CREATE FUNCTION check_shipment_command_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM business_events e JOIN sales_orders o ON o.id=e."sourceId" AND o."organizationId"=e."organizationId"
    WHERE e.id=NEW.id AND e."organizationId"=NEW."organizationId" AND e."sourceId"=NEW."salesOrderId" AND e."actorId"=NEW."actorId"
    AND e."eventType"='delivery.shipment.'||lower(NEW.operation) AND e."idempotencyKey"=NEW."commandId" AND o.channel='DELIVERY') THEN
  RAISE EXCEPTION 'Shipment command does not match its original tenant, order and actor' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER scoped_command BEFORE INSERT ON delivery_shipment_commands FOR EACH ROW EXECUTE FUNCTION check_shipment_command_scope();

CREATE FUNCTION check_shipment_document_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='delivery_shipments' THEN
   IF EXISTS(SELECT FROM delivery_shipment_commands e WHERE e.id=NEW."eventId" AND e."organizationId"=NEW."organizationId" AND e."salesOrderId"=NEW."salesOrderId" AND e.operation='DISPATCH' AND e."resultId"=NEW.id) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='delivery_shipment_proofs' THEN
   IF EXISTS(SELECT FROM delivery_shipments s JOIN delivery_shipment_commands e ON e."organizationId"=s."organizationId" AND e."salesOrderId"=s."salesOrderId"
    WHERE s.id=NEW."shipmentId" AND e.id=NEW."eventId" AND e.operation='PROOF' AND e."resultId"=NEW.id) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='delivery_shipment_lines' THEN
   IF EXISTS(SELECT FROM delivery_shipments s JOIN delivery_goods_issues g ON g.id=s."goodsIssueId" AND g."organizationId"=s."organizationId"
    JOIN delivery_goods_issue_lines gl ON gl."goodsIssueId"=g.id AND gl."organizationId"=s."organizationId" AND gl."locationId"=s."locationId"
    JOIN inventory_transactions m ON m."organizationId"=s."organizationId" AND m."locationId"=s."locationId" AND m."itemId"=gl."itemId"
    JOIN sales_order_lines ol ON ol.id=gl."salesOrderLineId" AND ol."salesOrderId"=s."salesOrderId"
    WHERE s.id=NEW."shipmentId" AND g."commandEventId"=s."eventId" AND gl.id=NEW."goodsIssueLineId" AND gl."salesOrderLineId"=NEW."salesOrderLineId"
    AND gl."itemId"=NEW."itemId" AND m.id=NEW."inventoryTransactionId" AND m.type='SALE' AND m."referenceType"='SALES_ORDER'
    AND m."referenceId"=gl."salesOrderLineId" AND m."referenceNumber"=g."issueNumber" AND m.quantity=-NEW.quantity AND m."totalCost"=NEW.cost
    AND ((NEW."trackedPickId" IS NULL AND cardinality(m."serialNumbers")=0 AND m."batchNumber" IS NULL AND m."expiryDate" IS NULL) OR
      EXISTS(SELECT FROM delivery_tracked_picks pk WHERE pk.id=NEW."trackedPickId" AND pk."organizationId"=s."organizationId"
       AND pk."salesOrderLineId"=gl."salesOrderLineId" AND pk."issueMovementId"=m.id AND pk."issuedValue"=NEW.cost AND pk.quantity=NEW.quantity AND pk.state='ISSUED'))
    AND (NEW."replacementForLineId" IS NULL OR EXISTS(SELECT FROM delivery_shipment_lines original JOIN delivery_shipments os ON os.id=original."shipmentId"
      JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=original.id WHERE os."salesOrderId"=s."salesOrderId" AND os."organizationId"=s."organizationId"
      AND original."salesOrderLineId"=gl."salesOrderLineId" AND original.id=NEW."replacementForLineId" AND p."refusedQuantity">=NEW.quantity+
        (SELECT coalesce(sum(quantity),0) FROM delivery_shipment_lines WHERE "replacementForLineId"=original.id)+
        (SELECT coalesce(sum(quantity),0) FROM delivery_shipment_cancellations WHERE "replacementForLineId"=original.id)))) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='delivery_shipment_returns' THEN
   IF EXISTS(SELECT FROM delivery_shipment_lines l JOIN delivery_shipments s ON s.id=l."shipmentId"
    JOIN delivery_shipment_commands ec ON ec.id=s."eventId" JOIN delivery_shipment_proof_lines pl ON pl."shipmentLineId"=l.id
    JOIN delivery_shipment_proofs p ON p.id=pl."proofId" JOIN delivery_shipment_commands ep ON ep.id=p."eventId"
    JOIN delivery_shipment_commands er ON er.id=NEW."eventId" AND er."organizationId"=s."organizationId" AND er."salesOrderId"=s."salesOrderId"
    JOIN inventory_transactions m ON m.id=NEW."inventoryTransactionId" AND m."organizationId"=s."organizationId" AND m."locationId"=s."locationId"
    JOIN inventory_transactions original ON original.id=l."inventoryTransactionId" WHERE l.id=NEW."shipmentLineId" AND er.operation='RESTOCK'
    AND er."resultId"=NEW.id AND er."actorId" NOT IN(ec."actorId",ep."actorId") AND m.type='SALES_RETURN' AND m."itemId"=l."itemId"
    AND m."referenceId"=l."salesOrderLineId" AND m."referenceNumber"=NEW.id AND m.quantity=NEW.quantity AND m."totalCost"=NEW.cost
    AND (m."batchNumber",m."serialNumbers",m."expiryDate") IS NOT DISTINCT FROM (original."batchNumber",original."serialNumbers",original."expiryDate")
    AND pl."refusedQuantity">=NEW.quantity+(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=l.id)
    AND NEW.cost+(SELECT coalesce(sum(cost),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=l.id)=
      round(pl."refusedCost"*(NEW.quantity+(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=l.id))/nullif(pl."refusedQuantity",0),2)
    AND (NEW.cost=0 OR EXISTS(SELECT FROM journal_entries j WHERE j.id=NEW."journalEntryId" AND j."organizationId"=s."organizationId"
     AND j."sourceId"=NEW.id AND j."sourceType"='DELIVERY_GOODS_ISSUE' AND j."postingPurpose"='REVERSAL' AND j.status='POSTED'))) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='delivery_shipment_credit_releases' THEN
   IF EXISTS(SELECT FROM delivery_shipment_cancellations c JOIN delivery_shipment_commands e ON e.id=c."eventId"
    WHERE e.id=NEW."eventId" AND e."organizationId"=NEW."organizationId" AND e."salesOrderId"=NEW."salesOrderId" AND e.operation='CANCEL' AND c.id=NEW."cancellationId" AND c."salesOrderLineId"=NEW."salesOrderLineId" AND c.quantity=NEW.quantity) THEN RETURN NEW; END IF;
 ELSIF TG_TABLE_NAME='delivery_shipment_cancellations' THEN
   IF EXISTS(SELECT FROM delivery_shipment_commands e JOIN sales_order_lines ol ON ol."salesOrderId"=e."salesOrderId"
    WHERE e.id=NEW."eventId" AND e.operation='CANCEL' AND ol.id=NEW."salesOrderLineId" AND
    (NEW."replacementForLineId" IS NULL OR EXISTS(SELECT FROM delivery_shipment_lines l JOIN delivery_shipments s ON s.id=l."shipmentId"
      JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=l.id WHERE l.id=NEW."replacementForLineId" AND l."salesOrderLineId"=ol.id AND s."salesOrderId"=e."salesOrderId"
      AND p."refusedQuantity">=NEW.quantity+(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_lines WHERE "replacementForLineId"=l.id)
        +(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_cancellations WHERE "replacementForLineId"=l.id)))) THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'Shipment evidence does not match its source, identity, value or remaining quantity' USING ERRCODE='23514';
END $$;
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['delivery_shipments','delivery_shipment_lines','delivery_shipment_proofs','delivery_shipment_returns','delivery_shipment_cancellations','delivery_shipment_credit_releases'] LOOP
 EXECUTE format('CREATE TRIGGER scoped_source BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION check_shipment_document_source()',t); END LOOP; END $$;

CREATE FUNCTION check_shipment_complete_proof() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM delivery_shipment_lines l LEFT JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=l.id AND p."proofId"=NEW.id
  LEFT JOIN delivery_tracked_picks pk ON pk.id=l."trackedPickId" WHERE l."shipmentId"=NEW."shipmentId" AND (p."proofId" IS NULL OR
   (pk."serialId" IS NOT NULL AND (p."acceptedQuantity"<>trunc(p."acceptedQuantity") OR p."refusedQuantity"<>trunc(p."refusedQuantity"))))) THEN
  RAISE EXCEPTION 'Every issued identity requires a complete recipient decision' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_shipment_proof AFTER INSERT ON delivery_shipment_proofs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_shipment_complete_proof();

CREATE FUNCTION check_split_bill_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b delivery_billing_outcomes%ROWTYPE; pid text;
BEGIN
 IF TG_TABLE_NAME='delivery_billing_outcomes' THEN SELECT * INTO b FROM delivery_billing_outcomes WHERE id=NEW.id;
 ELSE SELECT * INTO b FROM delivery_billing_outcomes WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD."billingOutcomeId" ELSE NEW."billingOutcomeId" END; END IF;
 IF b.id IS NULL OR NOT EXISTS(SELECT FROM delivery_shipments WHERE "organizationId"=b."organizationId" AND "salesOrderId"=b."salesOrderId") THEN RETURN NULL; END IF;
 SELECT p.id INTO pid FROM delivery_shipment_proofs p JOIN delivery_shipments s ON s.id=p."shipmentId"
  WHERE s."organizationId"=b."organizationId" AND s."salesOrderId"=b."salesOrderId" AND b."invoiceSourceKey"='delivery-proof:'||p.id;
 IF pid IS NULL OR NOT EXISTS(SELECT FROM delivery_shipment_proof_lines WHERE "proofId"=pid AND "acceptedQuantity">0)
  OR EXISTS(SELECT FROM (SELECT l."salesOrderLineId",l."itemId", sum(pl."acceptedQuantity") qty FROM delivery_shipment_proof_lines pl
      JOIN delivery_shipment_lines l ON l.id=pl."shipmentLineId" WHERE pl."proofId"=pid AND pl."acceptedQuantity">0 GROUP BY 1,2) accepted
    FULL JOIN (SELECT "salesOrderLineId","itemId","billedQuantity","deliveredQuantity" FROM delivery_billing_lines WHERE "billingOutcomeId"=b.id) il USING("salesOrderLineId","itemId")
    WHERE accepted.qty IS DISTINCT FROM il."billedQuantity" OR accepted.qty IS DISTINCT FROM il."deliveredQuantity") THEN
  RAISE EXCEPTION 'Invoice only the complete accepted quantity on the retained recipient proof' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_split_invoice_proof AFTER INSERT OR UPDATE ON delivery_billing_outcomes DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_split_bill_acceptance();
CREATE CONSTRAINT TRIGGER require_split_invoice_proof_lines AFTER INSERT OR UPDATE OR DELETE ON delivery_billing_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_split_bill_acceptance();

CREATE OR REPLACE FUNCTION preserve_delivery_credit_exposure() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE refused_release boolean:=false;
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Delivery credit history must be retained' USING ERRCODE='23514'; END IF;
 IF OLD.state='ISSUED' AND NEW.state='RELEASED' THEN
   SELECT EXISTS(SELECT FROM delivery_shipments WHERE "salesOrderId"=OLD."salesOrderId")
    AND OLD.amount=(SELECT coalesce(sum(gross),0) FROM delivery_shipment_credit_releases WHERE "organizationId"=OLD."organizationId" AND "salesOrderId"=OLD."salesOrderId")
    AND NOT EXISTS(SELECT FROM delivery_billing_outcomes WHERE "salesOrderId"=OLD."salesOrderId")
    AND NOT EXISTS(SELECT FROM sales_order_lines WHERE "salesOrderId"=OLD."salesOrderId" AND ("reservedQuantity">0 OR "deliveredQuantity">0 OR "billedQuantity">0))
    AND NOT EXISTS(SELECT FROM delivery_shipment_lines l JOIN delivery_shipments s ON s.id=l."shipmentId" LEFT JOIN delivery_shipment_proof_lines p ON p."shipmentLineId"=l.id
      WHERE s."salesOrderId"=OLD."salesOrderId" AND (p."shipmentLineId" IS NULL OR p."acceptedQuantity">0 OR p."refusedQuantity"<>(SELECT coalesce(sum(quantity),0) FROM delivery_shipment_returns WHERE "shipmentLineId"=l.id)))
   INTO refused_release;
 END IF;
 IF OLD.state IN('CONVERTED','RELEASED') OR (OLD."salesOrderId",OLD."organizationId",OLD."customerId",OLD.origin,OLD."createdAt") IS DISTINCT FROM
 (NEW."salesOrderId",NEW."organizationId",NEW."customerId",NEW.origin,NEW."createdAt") OR
 (OLD.state<>'HELD' AND (OLD.amount,OLD.currency) IS DISTINCT FROM (NEW.amount,NEW.currency))
 OR (OLD.state='RESERVED' AND NEW.state NOT IN('RESERVED','ISSUED','RELEASED'))
 OR (OLD.state='ISSUED' AND NEW.state NOT IN('ISSUED','CONVERTED') AND NOT refused_release)
 OR (OLD.state='HELD' AND NEW.state NOT IN('HELD','RESERVED','RELEASED')) THEN
  RAISE EXCEPTION 'Invalid delivery credit transition' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
COMMIT;
