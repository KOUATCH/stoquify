-- Additive only. Existing branches have no policy and no claims.
CREATE TABLE transformation_policies (
  "organizationId" text NOT NULL,
  "locationId" text NOT NULL,
  capability text NOT NULL,
  "moduleSlug" text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  mode text NOT NULL CHECK (mode IN ('OPEN','DRAIN','CLOSED')),
  "actorId" text NOT NULL,
  "decisionRef" text NOT NULL,
  "createdAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","locationId",capability,revision),
  FOREIGN KEY ("organizationId","locationId") REFERENCES locations ("organizationId",id) ON DELETE RESTRICT,
  CHECK ((capability IN ('trade_quotes','buyer_session') AND "moduleSlug"='sales')
      OR (capability='stock_claims' AND "moduleSlug"='inventory')
      OR (capability='external_commands' AND "moduleSlug"='payment_reconciliation'))
);

CREATE TABLE inventory_stock_claims (
  "organizationId" text NOT NULL,
  "sourceKind" text NOT NULL CHECK ("sourceKind" IN ('ORDER','GRANT')),
  "sourceId" text NOT NULL,
  "itemId" text NOT NULL,
  "locationId" text NOT NULL,
  quantity numeric(12,3) NOT NULL CHECK (quantity > 0),
  remaining numeric(12,3) NOT NULL CHECK (remaining BETWEEN 0 AND quantity),
  PRIMARY KEY ("organizationId","sourceKind","sourceId"),
  FOREIGN KEY ("organizationId","locationId") REFERENCES locations ("organizationId",id) ON DELETE RESTRICT,
  FOREIGN KEY ("itemId","locationId") REFERENCES inventory_levels ("itemId","locationId") ON DELETE RESTRICT
);
CREATE INDEX stock_claim_balance ON inventory_stock_claims ("itemId","locationId");

-- Even an older application or a negative-stock override must respect a live hold.
CREATE FUNCTION enforce_committed_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE held numeric; enrolled boolean;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD."quantityReserved" <> 0 THEN RAISE EXCEPTION 'Stock commitment requires release'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP='UPDATE' AND OLD."quantityReserved" <> 0 AND
    (OLD."itemId",OLD."locationId") IS DISTINCT FROM (NEW."itemId",NEW."locationId") THEN
    RAISE EXCEPTION 'Cannot move a committed balance';
  END IF;
  SELECT EXISTS (SELECT 1 FROM transformation_policies p
    JOIN locations l ON l.id=p."locationId" AND l."organizationId"=p."organizationId"
    WHERE p."locationId"=NEW."locationId" AND p.capability='stock_claims') INTO enrolled;
  IF enrolled OR NEW."quantityReserved" <> 0 OR (TG_OP='UPDATE' AND OLD."quantityReserved" <> 0) THEN
    SELECT COALESCE(sum(remaining),0) INTO held FROM inventory_stock_claims
      WHERE "itemId"=NEW."itemId" AND "locationId"=NEW."locationId";
    IF (enrolled AND NEW."quantityReserved" <> held)
       OR NEW."quantityReserved" < held OR NEW."quantityOnHand" < NEW."quantityReserved"
       OR NEW."quantityAvailable" <> NEW."quantityOnHand" - NEW."quantityReserved" THEN
      RAISE EXCEPTION 'Stock commitment floor violated';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER committed_stock BEFORE INSERT OR UPDATE OF "quantityOnHand","quantityReserved","quantityAvailable","itemId","locationId" OR DELETE
  ON inventory_levels FOR EACH ROW EXECUTE FUNCTION enforce_committed_stock();

CREATE FUNCTION enforce_claim_projection() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reserved numeric;
BEGIN
  SELECT v."quantityReserved" INTO reserved FROM inventory_levels v JOIN items i ON i.id=v."itemId"
    WHERE v."itemId"=NEW."itemId" AND v."locationId"=NEW."locationId" AND i."organizationId"=NEW."organizationId"
    FOR UPDATE OF v;
  IF reserved IS NULL OR reserved <> (SELECT sum(remaining) FROM inventory_stock_claims
      WHERE "itemId"=NEW."itemId" AND "locationId"=NEW."locationId") THEN
    RAISE EXCEPTION 'Missing stock projection';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER claim_projection AFTER INSERT OR UPDATE ON inventory_stock_claims
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION enforce_claim_projection();

CREATE TABLE trade_quote_versions (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  "locationId" text NOT NULL,
  "customerId" text NOT NULL,
  "actorId" text NOT NULL,
  "commandId" text NOT NULL,
  "requestHash" text NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines)='array' AND jsonb_array_length(lines)>0),
  subtotal numeric(14,2) NOT NULL CHECK (subtotal>=0),
  tax numeric(14,2) NOT NULL CHECK (tax>=0),
  total numeric(14,2) NOT NULL CHECK (total=subtotal+tax),
  "createdAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","quoteId",version),
  UNIQUE ("organizationId","commandId"),
  FOREIGN KEY ("organizationId","locationId") REFERENCES locations ("organizationId",id) ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","customerId") REFERENCES customers ("organizationId",id) ON DELETE RESTRICT
);

-- Only independent pricing approval may populate this table. Draft creation never does.
CREATE TABLE trade_quote_approvals (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "approvedBy" text NOT NULL,
  "expiresAt" timestamptz(3) NOT NULL,
  "revokedAt" timestamptz(3),
  PRIMARY KEY ("organizationId","quoteId",version),
  FOREIGN KEY ("organizationId","quoteId",version) REFERENCES trade_quote_versions ON DELETE RESTRICT
);

CREATE TABLE trade_buyer_grants (
  "inviteHash" text PRIMARY KEY,
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "recipientHash" text NOT NULL,
  "verifiedProofHash" text,
  "sessionHash" text UNIQUE,
  "sessionExpiresAt" timestamptz(3),
  "expiresAt" timestamptz(3) NOT NULL,
  "revokedAt" timestamptz(3),
  FOREIGN KEY ("organizationId","quoteId",version) REFERENCES trade_quote_approvals ON DELETE RESTRICT,
  CONSTRAINT buyer_grant_identity UNIQUE ("organizationId","quoteId",version,"inviteHash"),
  CHECK (("sessionHash" IS NULL)=("sessionExpiresAt" IS NULL) AND
         ("sessionHash" IS NULL)=("verifiedProofHash" IS NULL) AND "sessionExpiresAt"<="expiresAt")
);
CREATE INDEX buyer_revision ON trade_buyer_grants ("organizationId","quoteId",version);

-- The independent contact verifier supplies this evidence, never the link issuer.
CREATE TABLE trade_recipient_proofs (
  "proofHash" text PRIMARY KEY,
  "inviteHash" text NOT NULL REFERENCES trade_buyer_grants ON DELETE RESTRICT,
  "recipientHash" text NOT NULL,
  "expiresAt" timestamptz(3) NOT NULL,
  "revokedAt" timestamptz(3)
);
CREATE INDEX recipient_invitation ON trade_recipient_proofs ("inviteHash");

CREATE TABLE trade_quote_responses (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "inviteHash" text NOT NULL UNIQUE,
  "commandId" text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('ACCEPT','DECLINE')),
  "receiptId" text NOT NULL UNIQUE,
  "createdAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","quoteId",version),
  UNIQUE ("organizationId","commandId"),
  CONSTRAINT response_identity UNIQUE ("organizationId","quoteId",version,"inviteHash"),
  CONSTRAINT response_grant_identity FOREIGN KEY ("organizationId","quoteId",version,"inviteHash")
    REFERENCES trade_buyer_grants ("organizationId","quoteId",version,"inviteHash") ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","quoteId",version) REFERENCES trade_quote_versions ON DELETE RESTRICT
);

-- Revocation is monotone. A grant may also bind a verified session exactly once.
CREATE FUNCTION retain_buyer_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD."revokedAt" IS NULL THEN
    IF NEW."revokedAt" IS NOT NULL AND (to_jsonb(NEW)-'revokedAt')=(to_jsonb(OLD)-'revokedAt') THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='trade_buyer_grants' THEN
      IF OLD."sessionHash" IS NULL AND NEW."sessionHash" IS NOT NULL
         AND (to_jsonb(NEW)-'sessionHash'-'sessionExpiresAt'-'verifiedProofHash') =
             (to_jsonb(OLD)-'sessionHash'-'sessionExpiresAt'-'verifiedProofHash')
         AND EXISTS (SELECT 1 FROM trade_recipient_proofs p WHERE p."proofHash"=NEW."verifiedProofHash"
           AND p."inviteHash"=NEW."inviteHash" AND p."recipientHash"=NEW."recipientHash"
           AND p."revokedAt" IS NULL AND p."expiresAt">=NEW."sessionExpiresAt"
           AND NEW."sessionExpiresAt">clock_timestamp()) THEN RETURN NEW; END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'Buyer authority cannot be rewritten';
END $$;
CREATE TRIGGER grant_evidence BEFORE UPDATE OR DELETE ON trade_buyer_grants
  FOR EACH ROW EXECUTE FUNCTION retain_buyer_evidence();
CREATE TRIGGER approval_evidence BEFORE UPDATE OR DELETE ON trade_quote_approvals
  FOR EACH ROW EXECUTE FUNCTION retain_buyer_evidence();
CREATE TRIGGER proof_evidence BEFORE UPDATE OR DELETE ON trade_recipient_proofs
  FOR EACH ROW EXECUTE FUNCTION retain_buyer_evidence();

CREATE FUNCTION preserve_transformation_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='inventory_stock_claims' AND TG_OP='UPDATE' THEN
    IF NEW.remaining < OLD.remaining AND (to_jsonb(NEW)-'remaining')=(to_jsonb(OLD)-'remaining') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Retained business history cannot be rewritten';
END $$;
CREATE TRIGGER policy_history BEFORE UPDATE OR DELETE ON transformation_policies
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();
CREATE TRIGGER stock_claim_history BEFORE UPDATE OR DELETE ON inventory_stock_claims
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();
CREATE TRIGGER trade_version_history BEFORE UPDATE OR DELETE ON trade_quote_versions
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();
CREATE TRIGGER trade_response_history BEFORE UPDATE OR DELETE ON trade_quote_responses
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();
