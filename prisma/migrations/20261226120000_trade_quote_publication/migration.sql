-- Existing X08 grants have no publication binding and cannot enter the public route.
CREATE TABLE trade_quote_publications (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "document" jsonb NOT NULL,
  "documentHash" text NOT NULL CHECK ("documentHash" ~ '^[a-f0-9]{64}$'),
  "pricingHash" text NOT NULL,
  "recipientHash" text NOT NULL,
  "issuedById" text NOT NULL,
  "issuedAt" timestamptz(3) NOT NULL,
  "pdfEn" bytea NOT NULL CHECK (octet_length("pdfEn") > 0),
  "pdfFr" bytea NOT NULL CHECK (octet_length("pdfFr") > 0),
  PRIMARY KEY ("organizationId","quoteId",version),
  CONSTRAINT publication_identity UNIQUE ("organizationId","quoteId",version,"documentHash","recipientHash"),
  FOREIGN KEY ("organizationId","quoteId",version) REFERENCES trade_quote_approvals ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","issuedById") REFERENCES users ("organizationId",id) ON DELETE RESTRICT
);
CREATE TRIGGER publication_history BEFORE UPDATE OR DELETE ON trade_quote_publications
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();

ALTER TABLE trade_buyer_grants
  ADD COLUMN "publicationHash" text,
  ADD COLUMN "issuedAt" timestamptz(3),
  ADD CONSTRAINT publication_issue CHECK (("publicationHash" IS NULL) = ("issuedAt" IS NULL)),
  ADD CONSTRAINT grant_publication FOREIGN KEY ("organizationId","quoteId",version,"publicationHash","recipientHash")
    REFERENCES trade_quote_publications ("organizationId","quoteId",version,"documentHash","recipientHash") ON DELETE RESTRICT;

ALTER TABLE trade_recipient_proofs
  ADD COLUMN "verifierId" text,
  ADD COLUMN "verifierRevision" integer,
  ADD COLUMN "verifiedAt" timestamptz(3),
  ADD COLUMN "evidenceHash" text,
  ADD CONSTRAINT in_person_evidence CHECK (
    num_nonnulls("verifierId","verifierRevision","verifiedAt","evidenceHash") IN (0,4)
    AND "evidenceHash" ~ '^[a-f0-9]{64}$' AND "verifiedAt" < "expiresAt");
CREATE UNIQUE INDEX one_in_person_check ON trade_recipient_proofs ("inviteHash") WHERE "verifierId" IS NOT NULL;

-- Widen the existing decision check in a single statement, preserving all previous receipts.
ALTER TABLE trade_quote_responses
  DROP CONSTRAINT trade_quote_responses_decision_check,
  ADD CONSTRAINT trade_quote_responses_decision_check CHECK (decision IN ('ACCEPT','DECLINE','REQUEST_CHANGE'));
