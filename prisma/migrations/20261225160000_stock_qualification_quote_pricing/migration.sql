-- Existing revisions and quotes stay readable. They carry no new approval evidence.
ALTER TABLE transformation_policies
  ADD COLUMN "stockCountSessionId" text,
  ADD COLUMN "qualificationHash" text,
  ADD COLUMN "adoptedClaims" integer,
  ADD CONSTRAINT stock_review_pair CHECK (
    ("stockCountSessionId" IS NULL AND "qualificationHash" IS NULL AND "adoptedClaims" IS NULL)
    OR (capability='stock_claims' AND mode='OPEN' AND "stockCountSessionId" IS NOT NULL
        AND "qualificationHash" IS NOT NULL AND "qualificationHash" ~ '^[0-9a-f]{64}$'
        AND "adoptedClaims" IS NOT NULL AND "adoptedClaims">=0)
  );

CREATE FUNCTION require_stock_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.capability='stock_claims' AND NEW.mode='OPEN' AND NEW."qualificationHash" IS NULL
    THEN RAISE EXCEPTION 'Stock enrollment requires a reviewed count'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stock_review_basis BEFORE INSERT ON transformation_policies
  FOR EACH ROW EXECUTE FUNCTION require_stock_review();

ALTER TABLE trade_quote_versions ADD COLUMN "pricingSnapshot" jsonb, ADD COLUMN "pricingHash" text,
  ADD CONSTRAINT quote_price_pair CHECK (
    ("pricingSnapshot" IS NULL AND "pricingHash" IS NULL) OR
    ("pricingSnapshot" IS NOT NULL AND jsonb_typeof("pricingSnapshot")='object'
     AND "pricingHash" IS NOT NULL AND "pricingHash" ~ '^[0-9a-f]{64}$'));
ALTER TABLE trade_quote_approvals ADD COLUMN "pricingHash" text, ADD COLUMN "commandId" text, ADD COLUMN "authorityRevision" integer,
  ADD CONSTRAINT quote_approval_pair CHECK (
    ("commandId" IS NULL AND "pricingHash" IS NULL AND "authorityRevision" IS NULL) OR
    ("commandId" IS NOT NULL AND "pricingHash" IS NOT NULL AND "authorityRevision" IS NOT NULL AND "authorityRevision">0)),
  ADD CONSTRAINT quote_approval_command UNIQUE ("organizationId","commandId");

CREATE TABLE trade_quote_price_policies (
  "organizationId" text NOT NULL,
  "locationId" text NOT NULL,
  "itemId" text NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  "floorPrice" numeric(12,2) NOT NULL CHECK ("floorPrice">0 AND "floorPrice" <> 'NaN'),
  "minimumMarginPercent" numeric(6,3) NOT NULL DEFAULT 0 CHECK ("minimumMarginPercent" BETWEEN 0 AND 100),
  "taxInclusive" boolean NOT NULL DEFAULT false,
  "expiresAt" timestamptz(3) NOT NULL,
  "revokedAt" timestamptz(3),
  PRIMARY KEY ("organizationId","locationId","itemId",revision),
  FOREIGN KEY ("organizationId","locationId") REFERENCES locations ("organizationId",id) ON DELETE RESTRICT
);
CREATE TABLE trade_quote_authorities (
  "organizationId" text NOT NULL,
  "locationId" text NOT NULL,
  "userId" text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('PROPOSE','APPROVE')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  "expiresAt" timestamptz(3) NOT NULL,
  "revokedAt" timestamptz(3),
  PRIMARY KEY ("organizationId","locationId","userId",operation,revision),
  FOREIGN KEY ("organizationId","userId") REFERENCES users ("organizationId",id) ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","locationId") REFERENCES locations ("organizationId",id) ON DELETE RESTRICT
);

-- Serialize first publication and replacement against the shared tenant admission lock.
CREATE FUNCTION lock_quote_policy_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous integer;
BEGIN
  PERFORM id FROM organizations WHERE id=NEW."organizationId" FOR UPDATE;
  IF TG_TABLE_NAME='trade_quote_price_policies' THEN
    PERFORM id FROM items WHERE id=NEW."itemId" AND "organizationId"=NEW."organizationId" FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invalid quote item scope'; END IF;
    SELECT MAX(revision) INTO previous FROM trade_quote_price_policies
      WHERE "organizationId"=NEW."organizationId" AND "locationId"=NEW."locationId" AND "itemId"=NEW."itemId";
  ELSE
    SELECT MAX(revision) INTO previous FROM trade_quote_authorities
      WHERE "organizationId"=NEW."organizationId" AND "locationId"=NEW."locationId"
        AND "userId"=NEW."userId" AND operation=NEW.operation;
  END IF;
  IF NEW.revision<>COALESCE(previous,0)+1 THEN RAISE EXCEPTION 'Stale quote policy revision'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER price_revision BEFORE INSERT ON trade_quote_price_policies
  FOR EACH ROW EXECUTE FUNCTION lock_quote_policy_revision();
CREATE TRIGGER authority_revision BEFORE INSERT ON trade_quote_authorities
  FOR EACH ROW EXECUTE FUNCTION lock_quote_policy_revision();
CREATE TRIGGER price_history BEFORE UPDATE OR DELETE ON trade_quote_price_policies
  FOR EACH ROW EXECUTE FUNCTION retain_buyer_evidence();
CREATE TRIGGER authority_history BEFORE UPDATE OR DELETE ON trade_quote_authorities
  FOR EACH ROW EXECUTE FUNCTION retain_buyer_evidence();

CREATE FUNCTION check_trade_approval_basis() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM trade_quote_versions v
    JOIN trade_quote_authorities a ON a."organizationId"=v."organizationId" AND a."locationId"=v."locationId"
      AND a."userId"=NEW."approvedBy" AND a.operation='APPROVE' AND a.revision=NEW."authorityRevision"
      AND a."revokedAt" IS NULL AND a."expiresAt">=NEW."expiresAt"
    WHERE v."organizationId"=NEW."organizationId" AND v."quoteId"=NEW."quoteId" AND v.version=NEW.version
      AND NEW."expiresAt">clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM trade_quote_authorities newer
        WHERE newer."organizationId"=a."organizationId" AND newer."locationId"=a."locationId"
          AND newer."userId"=a."userId" AND newer.operation=a.operation AND newer.revision>a.revision)
      AND v."pricingHash"=NEW."pricingHash" AND v."actorId"<>NEW."approvedBy"
      AND NOT EXISTS (SELECT 1 FROM trade_quote_versions newer
        WHERE newer."organizationId"=v."organizationId" AND newer."quoteId"=v."quoteId" AND newer.version>v.version))
    THEN RAISE EXCEPTION 'Quote approval requires a current independent pricing decision'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_basis BEFORE INSERT ON trade_quote_approvals
  FOR EACH ROW EXECUTE FUNCTION check_trade_approval_basis();
