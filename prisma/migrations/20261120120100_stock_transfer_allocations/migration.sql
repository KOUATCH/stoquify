-- Existing transfer movements retain their original history and have no native allocations.
-- AlterTable
ALTER TABLE "serial_numbers" ADD COLUMN     "inTransitTransferLineId" TEXT;

-- CreateTable
CREATE TABLE "stock_transfer_allocations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "transferLineId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "dispatchMovementId" TEXT NOT NULL,
    "serialId" TEXT,
    "batchNumber" TEXT,
    "expiryDate" TIMESTAMP(3),
    "dispatchedQuantity" DECIMAL(12,3) NOT NULL,
    "dispatchedValue" DECIMAL(14,2) NOT NULL,
    "receivedQuantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "receivedValue" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_transfer_allocation_receipts" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "allocationId" TEXT NOT NULL,
    "movementId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "value" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_transfer_allocation_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transfer_allocations_transfer_idx" ON "stock_transfer_allocations"("organizationId", "transferId", "transferLineId");

-- CreateIndex
CREATE INDEX "transfer_allocations_dispatch_idx" ON "stock_transfer_allocations"("dispatchMovementId");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_allocations_serial_line_key" ON "stock_transfer_allocations"("serialId", "transferLineId");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_allocations_scope_key" ON "stock_transfer_allocations"("organizationId", "itemId", "id");

-- CreateIndex
CREATE INDEX "transfer_allocation_receipts_movement_idx" ON "stock_transfer_allocation_receipts"("movementId");

-- CreateIndex
CREATE UNIQUE INDEX "transfer_allocation_receipts_movement_key" ON "stock_transfer_allocation_receipts"("allocationId", "movementId");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_transactions_transfer_scope_key" ON "inventory_transactions"("organizationId", "itemId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "serial_numbers_transfer_scope_key" ON "serial_numbers"("organizationId", "itemId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfers_org_id_key" ON "stock_transfers"("organizationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_transfer_lines_scope_key" ON "stock_transfer_lines"("transferId", "itemId", "id");

-- AddForeignKey
ALTER TABLE "serial_numbers" ADD CONSTRAINT "serial_numbers_transit_allocation_fkey" FOREIGN KEY ("id", "inTransitTransferLineId") REFERENCES "stock_transfer_allocations"("serialId", "transferLineId") ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_transfer_fkey" FOREIGN KEY ("organizationId", "transferId") REFERENCES "stock_transfers"("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_line_fkey" FOREIGN KEY ("transferId", "itemId", "transferLineId") REFERENCES "stock_transfer_lines"("transferId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_movement_fkey" FOREIGN KEY ("organizationId", "itemId", "dispatchMovementId") REFERENCES "inventory_transactions"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_serial_fkey" FOREIGN KEY ("organizationId", "itemId", "serialId") REFERENCES "serial_numbers"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocation_receipts" ADD CONSTRAINT "transfer_allocation_receipts_allocation_fkey" FOREIGN KEY ("organizationId", "itemId", "allocationId") REFERENCES "stock_transfer_allocations"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "stock_transfer_allocation_receipts" ADD CONSTRAINT "transfer_allocation_receipts_movement_fkey" FOREIGN KEY ("organizationId", "itemId", "movementId") REFERENCES "inventory_transactions"("organizationId", "itemId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "serial_numbers" ADD CONSTRAINT "serial_numbers_transit_holder_check" CHECK (
    (status = 'IN_TRANSIT' AND "locationId" IS NULL AND "inTransitTransferLineId" IS NOT NULL)
    OR (status <> 'IN_TRANSIT' AND "inTransitTransferLineId" IS NULL)
);

ALTER TABLE "stock_transfer_allocations" ADD CONSTRAINT "transfer_allocations_amounts_check" CHECK (
    "dispatchedQuantity" > 0 AND "dispatchedValue" >= 0
    AND "receivedQuantity" BETWEEN 0 AND "dispatchedQuantity"
    AND "receivedValue" BETWEEN 0 AND "dispatchedValue"
    AND ("receivedQuantity" > 0 OR "receivedValue" = 0)
    AND ("receivedQuantity" < "dispatchedQuantity" OR "receivedValue" = "dispatchedValue")
    AND ("serialId" IS NULL OR ("dispatchedQuantity" = 1 AND "receivedQuantity" IN (0,1)))
    AND ("serialId" IS NOT NULL OR "batchNumber" IS NOT NULL OR "expiryDate" IS NOT NULL)
    AND ("batchNumber" IS NULL OR length(btrim("batchNumber")) > 0)
    AND length(btrim("currency")) > 0
);
ALTER TABLE "stock_transfer_allocation_receipts" ADD CONSTRAINT "transfer_allocation_receipts_amounts_check"
    CHECK (quantity > 0 AND value >= 0);

-- A line contains one balance for each non-serialized lot/expiry group.
CREATE UNIQUE INDEX "transfer_allocations_lot_line_key" ON "stock_transfer_allocations"
    ("transferLineId", COALESCE("batchNumber", ''), COALESCE("expiryDate", '-infinity'::timestamp))
    WHERE "serialId" IS NULL;

CREATE FUNCTION preserve_transfer_allocation_history() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' OR TG_TABLE_NAME = 'stock_transfer_allocation_receipts' THEN
        RAISE EXCEPTION 'Posted stock custody evidence is immutable' USING ERRCODE = '23514';
    END IF;
    IF (to_jsonb(NEW) - 'receivedQuantity' - 'receivedValue') IS DISTINCT FROM
       (to_jsonb(OLD) - 'receivedQuantity' - 'receivedValue')
       OR NEW."receivedQuantity" < OLD."receivedQuantity" OR NEW."receivedValue" < OLD."receivedValue" THEN
        RAISE EXCEPTION 'Original stock dispatch allocation must be retained' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "transfer_allocations_preserve_dispatch" BEFORE UPDATE OR DELETE ON "stock_transfer_allocations"
FOR EACH ROW EXECUTE FUNCTION preserve_transfer_allocation_history();
CREATE TRIGGER "transfer_receipts_preserve_history" BEFORE UPDATE OR DELETE ON "stock_transfer_allocation_receipts"
FOR EACH ROW EXECUTE FUNCTION preserve_transfer_allocation_history();
