-- The loss is a terminal, non-financial outcome. Approval and invitation
-- revocations are recorded in the same transaction before the loss is retained.
CREATE TABLE trade_quote_losses (
  "organizationId" text NOT NULL,
  "quoteId" text NOT NULL,
  version integer NOT NULL,
  "actorId" text NOT NULL,
  "commandId" text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('PRICE','TIMING','COMPETITOR','NO_RESPONSE','OTHER')),
  "createdAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("organizationId","quoteId",version),
  UNIQUE ("organizationId","commandId"),
  FOREIGN KEY ("organizationId","actorId") REFERENCES users ("organizationId",id) ON DELETE RESTRICT,
  FOREIGN KEY ("organizationId","quoteId",version) REFERENCES trade_quote_versions ON DELETE RESTRICT
);
CREATE TRIGGER loss_history BEFORE UPDATE OR DELETE ON trade_quote_losses
  FOR EACH ROW EXECUTE FUNCTION preserve_transformation_history();

CREATE FUNCTION check_trade_quote_loss() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM trade_quote_losses l
      WHERE l."organizationId"=NEW."organizationId" AND l."quoteId"=NEW."quoteId") THEN
    RAISE EXCEPTION 'Quotation already closed';
  END IF;
  IF TG_TABLE_NAME<>'trade_quote_losses' THEN RETURN NEW; END IF;
  IF (
    NOT EXISTS (SELECT 1 FROM trade_quote_versions v
      WHERE v."organizationId"=NEW."organizationId" AND v."quoteId"=NEW."quoteId"
        AND v.version=NEW.version AND v."actorId"=NEW."actorId")
    OR EXISTS (SELECT 1 FROM trade_quote_versions v
      WHERE v."organizationId"=NEW."organizationId" AND v."quoteId"=NEW."quoteId" AND v.version>NEW.version)
    OR EXISTS (SELECT 1 FROM trade_quote_responses r
      WHERE r."organizationId"=NEW."organizationId" AND r."quoteId"=NEW."quoteId" AND r.version=NEW.version AND r.decision='ACCEPT')
    OR EXISTS (SELECT 1 FROM trade_quote_approvals a
      WHERE a."organizationId"=NEW."organizationId" AND a."quoteId"=NEW."quoteId" AND a.version=NEW.version AND a."revokedAt" IS NULL)
    OR EXISTS (SELECT 1 FROM trade_buyer_grants g
      WHERE g."organizationId"=NEW."organizationId" AND g."quoteId"=NEW."quoteId" AND g.version=NEW.version AND g."revokedAt" IS NULL)
  ) THEN RAISE EXCEPTION 'Quotation must be withdrawn before recording a loss'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER loss_basis BEFORE INSERT ON trade_quote_losses
  FOR EACH ROW EXECUTE FUNCTION check_trade_quote_loss();
CREATE TRIGGER version_not_lost BEFORE INSERT ON trade_quote_versions
  FOR EACH ROW EXECUTE FUNCTION check_trade_quote_loss();
CREATE TRIGGER approval_not_lost BEFORE INSERT ON trade_quote_approvals
  FOR EACH ROW EXECUTE FUNCTION check_trade_quote_loss();
CREATE TRIGGER response_not_lost BEFORE INSERT ON trade_quote_responses
  FOR EACH ROW EXECUTE FUNCTION check_trade_quote_loss();
