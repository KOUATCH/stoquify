BEGIN;
-- Check the native document and its movement rows together at commit. The writer records
-- their identities before posting stock and accounting, all in the same transaction.
CREATE FUNCTION check_complete_shipment_issue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE shipment delivery_shipments%ROWTYPE; native delivery_goods_issues%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME='delivery_shipments' THEN
   SELECT * INTO shipment FROM delivery_shipments WHERE id=NEW.id;
 ELSIF TG_TABLE_NAME='delivery_goods_issues' THEN
   SELECT * INTO shipment FROM delivery_shipments WHERE "goodsIssueId"=NEW.id;
 ELSE
   SELECT * INTO shipment FROM delivery_shipments WHERE "goodsIssueId"=CASE WHEN TG_OP='DELETE' THEN OLD."goodsIssueId" ELSE NEW."goodsIssueId" END;
 END IF;
 IF shipment.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO native FROM delivery_goods_issues WHERE id=shipment."goodsIssueId";
 IF native.id IS NULL OR (native."organizationId",native."salesOrderId",native."locationId",native."commandEventId") IS DISTINCT FROM
   (shipment."organizationId",shipment."salesOrderId",shipment."locationId",shipment."eventId") OR native.kind<>'ISSUE'
 OR native."totalCost" IS DISTINCT FROM (SELECT sum(cost) FROM delivery_shipment_lines WHERE "shipmentId"=shipment.id)
 OR (native."totalCost">0 AND NOT EXISTS(SELECT FROM journal_entries j WHERE j.id=native."journalEntryId" AND j."organizationId"=native."organizationId"
    AND j."postingBatchId"=native."ledgerPostingBatchId" AND j."sourceType"='DELIVERY_GOODS_ISSUE' AND j."sourceId"=native.id AND j."postingPurpose"='GOODS_ISSUE'
    AND j.status='POSTED'))
 OR EXISTS(SELECT FROM delivery_goods_issue_lines gl LEFT JOIN LATERAL (
    SELECT sum(l.quantity) qty,sum(l.cost) val,bool_or(l."inventoryTransactionId"=gl."inventoryTransactionId") linked
    FROM delivery_shipment_lines l WHERE l."shipmentId"=shipment.id AND l."goodsIssueLineId"=gl.id
   ) physical ON true WHERE gl."goodsIssueId"=native.id AND
     (gl.quantity IS DISTINCT FROM physical.qty OR gl."totalCost" IS DISTINCT FROM physical.val OR physical.linked IS DISTINCT FROM true))
 THEN RAISE EXCEPTION 'Shipment issue must retain all movement quantities, values and posted journal evidence' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_shipment_issue AFTER INSERT ON delivery_shipments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_complete_shipment_issue();
CREATE CONSTRAINT TRIGGER complete_native_issue AFTER INSERT OR UPDATE ON delivery_goods_issues DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_complete_shipment_issue();
CREATE CONSTRAINT TRIGGER complete_native_issue_lines AFTER INSERT OR UPDATE OR DELETE ON delivery_goods_issue_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_complete_shipment_issue();

CREATE FUNCTION check_complete_shipment_command() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM business_events e WHERE e.id=NEW.id AND e.status='APPLIED') OR
    (CASE NEW.operation WHEN 'DISPATCH' THEN NOT EXISTS(SELECT FROM delivery_shipments WHERE "eventId"=NEW.id AND id=NEW."resultId")
    WHEN 'PROOF' THEN NOT EXISTS(SELECT FROM delivery_shipment_proofs WHERE "eventId"=NEW.id AND id=NEW."resultId")
    WHEN 'RESTOCK' THEN NOT EXISTS(SELECT FROM delivery_shipment_returns WHERE "eventId"=NEW.id AND id=NEW."resultId")
    WHEN 'CANCEL' THEN NOT EXISTS(SELECT FROM delivery_shipment_cancellations WHERE "eventId"=NEW.id) OR
        EXISTS(SELECT FROM delivery_shipment_cancellations c LEFT JOIN delivery_shipment_credit_releases r ON r."cancellationId"=c.id WHERE c."eventId"=NEW.id AND r."cancellationId" IS NULL)
    ELSE true END)
 THEN RAISE EXCEPTION 'A shipment command must retain its complete applied outcome' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_shipment_command AFTER INSERT ON delivery_shipment_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_complete_shipment_command();

-- This guard is restricted to native refusal inspections. Customer credit returns use their own proof and source identity.
CREATE FUNCTION check_inspected_shipment_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM delivery_shipment_commands e WHERE e."organizationId"=NEW."organizationId" AND e.operation='RESTOCK' AND e."resultId"=NEW."referenceNumber")
 AND NOT EXISTS(SELECT FROM delivery_shipment_returns r WHERE r.id=NEW."referenceNumber" AND r."inventoryTransactionId"=NEW.id) THEN
  RAISE EXCEPTION 'A refused shipment stock movement requires its completed inspection and journal evidence' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_shipment_return_movement AFTER INSERT ON inventory_transactions DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN(NEW.type='SALES_RETURN' AND NEW."referenceType"='SALES_ORDER') EXECUTE FUNCTION check_inspected_shipment_movement();
COMMIT;
