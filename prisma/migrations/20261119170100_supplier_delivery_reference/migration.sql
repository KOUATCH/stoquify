ALTER TABLE "goods_receipts"
  ADD COLUMN "supplierDeliveryReference" VARCHAR(128),
  ADD COLUMN "supplierDeliveryReferenceKey" VARCHAR(128),
  ADD COLUMN "supplierDeliveryReferenceReleasedAt" TIMESTAMP(3),
  ADD CONSTRAINT "goods_receipts_delivery_reference_pair_check" CHECK (
    ("supplierDeliveryReference" IS NULL AND "supplierDeliveryReferenceKey" IS NULL)
    OR (
      "supplierDeliveryReference" IS NOT NULL AND "supplierDeliveryReference" <> ''
      AND "supplierDeliveryReferenceKey" IS NOT NULL AND "supplierDeliveryReferenceKey" <> ''
    )
  ),
  ADD CONSTRAINT "goods_receipts_delivery_reference_release_check" CHECK (
    "supplierDeliveryReferenceReleasedAt" IS NULL
    OR ("supplierDeliveryReferenceKey" IS NOT NULL AND "status" = 'CANCELLED')
  );

CREATE UNIQUE INDEX "goods_receipts_active_delivery_reference_key"
  ON "goods_receipts" ("organizationId", "purchaseOrderId", "supplierDeliveryReferenceKey")
  WHERE "supplierDeliveryReferenceKey" IS NOT NULL AND "supplierDeliveryReferenceReleasedAt" IS NULL;
