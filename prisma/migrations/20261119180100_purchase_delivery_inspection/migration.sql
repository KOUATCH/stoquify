CREATE TABLE "purchase_deliveries" (
  "id" TEXT NOT NULL,
  "number" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "purchaseOrderId" TEXT NOT NULL,
  "locationId" TEXT NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "supplierDeliveryReference" VARCHAR(128),
  "allocationManifest" JSONB NOT NULL,
  CONSTRAINT "purchase_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_deliveries_org_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organizations" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_deliveries_order_fkey"
    FOREIGN KEY ("organizationId", "purchaseOrderId") REFERENCES "purchase_orders" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_deliveries_location_fkey"
    FOREIGN KEY ("organizationId", "locationId") REFERENCES "locations" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "purchase_deliveries_org_number_key"
  ON "purchase_deliveries" ("organizationId", "number");
CREATE UNIQUE INDEX "purchase_deliveries_scope_key"
  ON "purchase_deliveries" ("id", "organizationId", "purchaseOrderId", "locationId");
CREATE INDEX "purchase_deliveries_org_order_received_idx"
  ON "purchase_deliveries" ("organizationId", "purchaseOrderId", "receivedAt");

ALTER TABLE "goods_receipts" ADD COLUMN "purchaseDeliveryId" TEXT;
CREATE INDEX "goods_receipts_org_purchase_delivery_idx"
  ON "goods_receipts" ("organizationId", "purchaseDeliveryId");
ALTER TABLE "goods_receipts" ADD CONSTRAINT "goods_receipts_delivery_scope_fkey"
  FOREIGN KEY ("purchaseDeliveryId", "organizationId", "purchaseOrderId", "locationId")
  REFERENCES "purchase_deliveries" ("id", "organizationId", "purchaseOrderId", "locationId") ON DELETE RESTRICT ON UPDATE CASCADE;
