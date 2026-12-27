-- A reversal is a new, independently reviewed record. Rewriting the basis would
-- invalidate stock issue costs, allocations, eligibility and every later decision.
BEGIN;
CREATE FUNCTION retain_agent_posted_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted agent evidence is immutable. Use an independent financial decision.' USING ERRCODE='23514';
END $$;
CREATE TRIGGER agent_sale_retention BEFORE UPDATE OR DELETE ON commercial_agent_sale_postings
FOR EACH ROW EXECUTE FUNCTION retain_agent_posted_source();
CREATE TRIGGER agent_deposit_retention BEFORE UPDATE OR DELETE ON commercial_agent_deposit_allocations
FOR EACH ROW EXECUTE FUNCTION retain_agent_posted_source();
CREATE TRIGGER agent_commission_retention BEFORE UPDATE OR DELETE ON commercial_agent_commission_statements
FOR EACH ROW EXECUTE FUNCTION retain_agent_posted_source();

-- A compensating entry must only have one owner. The source type was added in
-- the preceding migration so this predicate can use the committed enum value.
CREATE UNIQUE INDEX agent_control_reversed_once ON journal_entries ("organizationId","reversalOfEntryId")
  WHERE "sourceType"='COMMERCIAL_AGENT_CONTROL' AND "reversalOfEntryId" IS NOT NULL;
COMMIT;
