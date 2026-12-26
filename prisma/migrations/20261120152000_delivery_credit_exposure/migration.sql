BEGIN;
CREATE UNIQUE INDEX "sales_orders_organizationId_customerId_id_key" ON sales_orders ("organizationId","customerId",id);
CREATE TABLE delivery_credit_exposures (
  "salesOrderId" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  amount DECIMAL(14,2) NOT NULL CHECK(amount >= 0),
  currency VARCHAR(3) NOT NULL CHECK(currency ~ '^[A-Z]{3}$'),
  state TEXT NOT NULL CHECK(state IN ('HELD','RESERVED','ISSUED','CONVERTED','RELEASED')),
  origin TEXT NOT NULL CHECK(origin IN ('NATIVE','LEGACY')),
  "lastDecisionEventId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "delivery_credit_exposures_organizationId_customerId_salesO_fkey"
    FOREIGN KEY ("organizationId","customerId","salesOrderId") REFERENCES sales_orders ("organizationId","customerId",id) ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "delivery_credit_exposures_organizationId_customerId_salesOr_key"
  ON delivery_credit_exposures ("organizationId","customerId","salesOrderId");
CREATE INDEX "delivery_credit_exposures_organizationId_customerId_state_idx" ON delivery_credit_exposures ("organizationId","customerId",state);

-- Existing stock commitments keep their exposure. No historical credit approval is invented.
INSERT INTO delivery_credit_exposures ("salesOrderId","organizationId","customerId",amount,currency,state,origin,"updatedAt")
SELECT o.id,o."organizationId",o."customerId",o.total,g.currency,
  CASE WHEN o.status IN ('DELIVERED','SHIPPED') OR EXISTS(SELECT 1 FROM delivery_goods_issues i WHERE i."organizationId"=o."organizationId" AND i."salesOrderId"=o.id AND i.kind='ISSUE') THEN 'ISSUED' ELSE 'RESERVED' END,
  'LEGACY',CURRENT_TIMESTAMP
FROM sales_orders o JOIN organizations g ON g.id=o."organizationId"
WHERE o.channel='DELIVERY' AND NOT EXISTS(SELECT 1 FROM delivery_billing_outcomes b WHERE b."organizationId"=o."organizationId" AND b."salesOrderId"=o.id AND b.status='POSTED')
AND (o.status IN ('CONFIRMED','PROCESSING','SHIPPED','DELIVERED')
  OR EXISTS(SELECT 1 FROM delivery_reservations r WHERE r."organizationId"=o."organizationId" AND r."salesOrderId"=o.id AND r.status='ACTIVE')
  OR EXISTS(SELECT 1 FROM delivery_goods_issues i WHERE i."organizationId"=o."organizationId" AND i."salesOrderId"=o.id AND i.kind='ISSUE'));

CREATE FUNCTION preserve_delivery_credit_exposure() RETURNS trigger AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Delivery credit history must be retained' USING ERRCODE='23514'; END IF;
  IF OLD.state IN ('CONVERTED','RELEASED') OR
     (OLD."salesOrderId",OLD."organizationId",OLD."customerId",OLD.origin,OLD."createdAt") IS DISTINCT FROM
     (NEW."salesOrderId",NEW."organizationId",NEW."customerId",NEW.origin,NEW."createdAt") OR
     (OLD.state <> 'HELD' AND (OLD.amount,OLD.currency) IS DISTINCT FROM (NEW.amount,NEW.currency))
     OR (OLD.state='RESERVED' AND NEW.state NOT IN ('RESERVED','ISSUED','RELEASED'))
     OR (OLD.state='ISSUED' AND NEW.state NOT IN ('ISSUED','CONVERTED'))
     OR (OLD.state='HELD' AND NEW.state NOT IN ('HELD','RESERVED','RELEASED')) THEN
    RAISE EXCEPTION 'Invalid delivery credit transition' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER delivery_credit_exposure_retention BEFORE UPDATE OR DELETE ON delivery_credit_exposures FOR EACH ROW EXECUTE FUNCTION preserve_delivery_credit_exposure();
COMMIT;
