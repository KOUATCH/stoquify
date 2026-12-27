-- A quotation can create one native order, even if two staff use different sessions.
-- The original response identifies its grant and frozen publication.
CREATE TABLE trade_quote_conversions (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "inviteHash" text NOT NULL,
  "customerId" text NOT NULL,
  "salesOrderId" text NOT NULL,
  "convertedById" text NOT NULL,
  "pricingHash" text NOT NULL,
  "documentHash" text NOT NULL,
  "priceTaxSnapshotHash" text NOT NULL,
  "convertedAt" timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("organizationId","quoteId"),
  CONSTRAINT conversion_order UNIQUE ("organizationId","customerId","salesOrderId"),
  CONSTRAINT conversion_response FOREIGN KEY ("organizationId","quoteId",version,"inviteHash")
    REFERENCES trade_quote_responses ("organizationId","quoteId",version,"inviteHash") ON DELETE RESTRICT,
  CONSTRAINT conversion_draft FOREIGN KEY ("organizationId","customerId","salesOrderId")
    REFERENCES sales_orders ("organizationId","customerId",id) ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","convertedById") REFERENCES users ("organizationId",id) ON DELETE RESTRICT
);
CREATE TRIGGER conversion_history BEFORE UPDATE OR DELETE ON trade_quote_conversions
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();
