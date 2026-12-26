CREATE TABLE "supplier_invoice_captures" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "makerId" TEXT NOT NULL,
    "documentSha256" TEXT NOT NULL,
    "byteLength" INTEGER NOT NULL,
    "objectKey" TEXT NOT NULL,
    "storageProvider" TEXT NOT NULL,
    "documentReference" TEXT NOT NULL,
    "layout" TEXT NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "scanProof" JSONB,
    "proposal" JSONB,
    "boundInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "supplier_invoice_captures_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ap_invoice_capture_digest_check" CHECK ("documentSha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "ap_invoice_capture_status_check" CHECK ("status" IN ('RESERVED','READY','UNSUPPORTED','REJECTED')),
    CONSTRAINT "ap_invoice_capture_size_check" CHECK ("byteLength" BETWEEN 1 AND 5242880 AND "revision" > 0 AND "templateVersion" > 0)
);

CREATE UNIQUE INDEX "supplier_invoice_captures_objectKey_key" ON "supplier_invoice_captures"("objectKey");
CREATE UNIQUE INDEX "ap_invoice_capture_document_key" ON "supplier_invoice_captures"("organizationId", "supplierId", "documentSha256");
CREATE INDEX "ap_invoice_capture_invoice_idx" ON "supplier_invoice_captures"("organizationId", "boundInvoiceId");

CREATE TABLE "supplier_invoice_capture_requests" (
    "organizationId" TEXT NOT NULL,
    "makerId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "captureId" TEXT NOT NULL,
    CONSTRAINT "ap_invoice_capture_request_pkey" PRIMARY KEY ("organizationId", "makerId", "requestKey"),
    CONSTRAINT "supplier_invoice_capture_requests_captureId_fkey" FOREIGN KEY ("captureId") REFERENCES "supplier_invoice_captures"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "supplier_invoice_capture_requests_captureId_idx" ON "supplier_invoice_capture_requests"("captureId");

CREATE TABLE "supplier_invoice_capture_bindings" (
    "preparationEventId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "captureId" TEXT NOT NULL,
    "captureRevision" INTEGER NOT NULL,
    CONSTRAINT "supplier_invoice_capture_bindings_pkey" PRIMARY KEY ("preparationEventId"),
    CONSTRAINT "supplier_invoice_capture_bindings_captureId_fkey" FOREIGN KEY ("captureId") REFERENCES "supplier_invoice_captures"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "supplier_invoice_capture_bindings_captureId_idx" ON "supplier_invoice_capture_bindings"("captureId");
