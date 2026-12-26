BEGIN;

CREATE TABLE delivery_shipment_invoice_lines (
  "shipmentLineId" text PRIMARY KEY REFERENCES delivery_shipment_proof_lines("shipmentLineId") ON DELETE RESTRICT,
  "organizationId" text NOT NULL,
  "billingLineId" text NOT NULL REFERENCES delivery_billing_lines(id) ON DELETE RESTRICT,
  "acceptedQuantity" numeric(12,3) NOT NULL CHECK ("acceptedQuantity" > 0),
  "acceptedCost" numeric(14,2) NOT NULL CHECK ("acceptedCost" >= 0)
);
CREATE INDEX delivery_shipment_invoice_native_line_idx ON delivery_shipment_invoice_lines("organizationId","billingLineId");

CREATE FUNCTION verify_delivery_shipment_invoice_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Retain the original accepted shipment and invoice link' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (
    SELECT FROM delivery_shipment_proof_lines p
    JOIN delivery_shipment_lines s ON s.id=p."shipmentLineId" AND s."shipmentId"=p."shipmentId"
    JOIN delivery_shipments h ON h.id=s."shipmentId"
    JOIN delivery_billing_lines l ON l.id=NEW."billingLineId" AND l."organizationId"=h."organizationId"
      AND l."salesOrderLineId"=s."salesOrderLineId" AND l."itemId"=s."itemId"
    JOIN delivery_billing_outcomes b ON b.id=l."billingOutcomeId" AND b."organizationId"=h."organizationId"
      AND b."salesOrderId"=h."salesOrderId" AND b."invoiceSourceKey"='delivery-proof:'||p."proofId"
    WHERE p."shipmentLineId"=NEW."shipmentLineId" AND h."organizationId"=NEW."organizationId"
      AND p."acceptedQuantity"=NEW."acceptedQuantity" AND p."acceptedCost"=NEW."acceptedCost"
  ) THEN RAISE EXCEPTION 'Invoice lineage requires the exact accepted quantity and cost of its own recipient proof' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delivery_shipment_invoice_line_immutable BEFORE INSERT OR UPDATE OR DELETE ON delivery_shipment_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION verify_delivery_shipment_invoice_line();

-- Qualify older already-posted proof invoices by exact native bill, tenant, order, item and line.
-- Multiple matching native invoice lines are ambiguous and must not claim the proof.
INSERT INTO delivery_shipment_invoice_lines("shipmentLineId","organizationId","billingLineId","acceptedQuantity","acceptedCost")
SELECT sl.id, h."organizationId", min(l.id), pl."acceptedQuantity",pl."acceptedCost"
FROM delivery_shipment_proof_lines pl JOIN delivery_shipment_lines sl ON sl.id=pl."shipmentLineId"
JOIN delivery_shipments h ON h.id=sl."shipmentId" AND h.id=pl."shipmentId"
JOIN delivery_billing_outcomes b ON b."organizationId"=h."organizationId" AND b."salesOrderId"=h."salesOrderId"
  AND b."invoiceSourceKey"='delivery-proof:'||pl."proofId"
JOIN delivery_billing_lines l ON l."billingOutcomeId"=b.id AND l."organizationId"=h."organizationId"
  AND l."salesOrderLineId"=sl."salesOrderLineId" AND l."itemId"=sl."itemId"
WHERE pl."acceptedQuantity">0 GROUP BY sl.id,h."organizationId",pl."acceptedQuantity",pl."acceptedCost" HAVING count(*)=1;

CREATE FUNCTION require_delivery_shipment_invoice_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT FROM delivery_shipment_proofs p JOIN delivery_shipments h ON h.id=p."shipmentId"
    JOIN delivery_shipment_proof_lines pl ON pl."proofId"=p.id AND pl."acceptedQuantity">0
    WHERE h."organizationId"=NEW."organizationId" AND h."salesOrderId"=NEW."salesOrderId" AND NEW."invoiceSourceKey"='delivery-proof:'||p.id
    AND NOT EXISTS (SELECT FROM delivery_shipment_invoice_lines x JOIN delivery_billing_lines l ON l.id=x."billingLineId"
      WHERE x."shipmentLineId"=pl."shipmentLineId" AND l."billingOutcomeId"=NEW.id)
  ) THEN RAISE EXCEPTION 'Every accepted proof line requires an immutable link to the posted invoice' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER require_delivery_shipment_invoice_lineage AFTER INSERT OR UPDATE ON delivery_billing_outcomes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW."invoiceSourceKey" LIKE 'delivery-proof:%')
  EXECUTE FUNCTION require_delivery_shipment_invoice_lineage();

CREATE VIEW delivery_active_shipment_credit AS
SELECT e."organizationId",e."customerId",e."salesOrderId",e.currency,
  CASE WHEN EXISTS(SELECT FROM delivery_shipments s WHERE s."organizationId"=e."organizationId" AND s."salesOrderId"=e."salesOrderId")
  THEN e.amount - coalesce((SELECT sum(b."totalAmount") FROM delivery_billing_outcomes b WHERE b."organizationId"=e."organizationId"
    AND b."salesOrderId"=e."salesOrderId" AND b.status='POSTED'),0)
    - coalesce((SELECT sum(r.gross) FROM delivery_shipment_credit_releases r WHERE r."organizationId"=e."organizationId"
    AND r."salesOrderId"=e."salesOrderId"),0)
  ELSE e.amount END AS amount FROM delivery_credit_exposures e WHERE e.state IN ('RESERVED','ISSUED');

COMMIT;
