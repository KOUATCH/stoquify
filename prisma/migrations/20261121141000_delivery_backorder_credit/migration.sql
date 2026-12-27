BEGIN;
CREATE TABLE delivery_shipment_credit_releases (
  "cancellationId" text PRIMARY KEY REFERENCES delivery_shipment_cancellations(id),
  "organizationId" text NOT NULL REFERENCES organizations(id), "salesOrderId" text NOT NULL REFERENCES sales_orders(id),
  "salesOrderLineId" text NOT NULL REFERENCES sales_order_lines(id), "eventId" text NOT NULL REFERENCES delivery_shipment_commands(id),
  quantity numeric(12,3) NOT NULL CHECK(quantity>0), net numeric(14,2) NOT NULL CHECK(net>=0),
  tax numeric(14,2) NOT NULL CHECK(tax>=0), discount numeric(14,2) NOT NULL CHECK(discount>=0),
  gross numeric(14,2) NOT NULL CHECK(gross=net+tax), currency varchar(3) NOT NULL CHECK(currency ~ '^[A-Z]{3}$')
);
CREATE INDEX delivery_credit_releases_order_idx ON delivery_shipment_credit_releases("organizationId","salesOrderId","salesOrderLineId");
CREATE TRIGGER retained_cancelled_delivery_credit BEFORE UPDATE OR DELETE ON delivery_shipment_credit_releases FOR EACH ROW EXECUTE FUNCTION retain_delivery_shipment_history();
COMMIT;
