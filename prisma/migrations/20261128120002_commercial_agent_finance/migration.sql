BEGIN;

ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'COMMERCIAL_AGENT_SETTLEMENT';
ALTER TYPE "AccountingSourceType" ADD VALUE IF NOT EXISTS 'COMMERCIAL_AGENT_DEPOSIT';

CREATE TABLE "commercial_agent_sale_postings" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "settlementId" TEXT NOT NULL,
  "grossAmount" DECIMAL(14,2) NOT NULL,
  "netAmount" DECIMAL(14,2) NOT NULL,
  "taxAmount" DECIMAL(14,2) NOT NULL,
  "costAmount" DECIMAL(14,2) NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "taxEvidenceReference" TEXT NOT NULL,
  "agentReceivableAccountId" TEXT NOT NULL,
  "depositClearingAccountId" TEXT NOT NULL,
  "journalEntryId" TEXT NOT NULL,
  "postingBatchId" TEXT NOT NULL,
  "postedById" TEXT NOT NULL,
  "postedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "payloadHash" TEXT NOT NULL,
  CONSTRAINT "agent_sale_settlement_key" UNIQUE ("settlementId"),
  CONSTRAINT "agent_sale_org_id_key" UNIQUE ("organizationId", "id"),
  CONSTRAINT "agent_sale_org_settlement_key" UNIQUE ("organizationId", "settlementId"),
  CONSTRAINT "agent_sale_journal_key" UNIQUE ("journalEntryId"),
  CONSTRAINT "agent_sale_batch_key" UNIQUE ("postingBatchId"),
  CONSTRAINT "agent_sale_amounts_ck" CHECK ("grossAmount" >= 0 AND "netAmount" >= 0 AND "taxAmount" >= 0 AND "costAmount" >= 0 AND "grossAmount" = "netAmount" + "taxAmount"),
  CONSTRAINT "agent_sale_evidence_ck" CHECK (btrim("taxEvidenceReference") <> '' AND "agentReceivableAccountId" <> "depositClearingAccountId"),
  CONSTRAINT "agent_sale_settlement_fk" FOREIGN KEY ("organizationId", "settlementId") REFERENCES "commercial_agent_settlements" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_sale_receivable_fk" FOREIGN KEY ("organizationId", "agentReceivableAccountId") REFERENCES "chart_of_accounts" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_sale_clearing_fk" FOREIGN KEY ("organizationId", "depositClearingAccountId") REFERENCES "chart_of_accounts" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_sale_journal_fk" FOREIGN KEY ("journalEntryId") REFERENCES "journal_entries" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_sale_batch_fk" FOREIGN KEY ("postingBatchId") REFERENCES "ledger_posting_batches" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "agent_sale_org_posted_idx" ON "commercial_agent_sale_postings" ("organizationId", "postedAt");

CREATE TABLE "commercial_agent_deposit_allocations" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "salePostingId" TEXT NOT NULL,
  "evidenceJournalLineId" TEXT NOT NULL,
  "journalEntryId" TEXT NOT NULL,
  "postingBatchId" TEXT NOT NULL,
  "amount" DECIMAL(14,2) NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "verifiedById" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "payloadHash" TEXT NOT NULL,
  CONSTRAINT "agent_deposit_evidence_key" UNIQUE ("evidenceJournalLineId"),
  CONSTRAINT "agent_deposit_journal_key" UNIQUE ("journalEntryId"),
  CONSTRAINT "agent_deposit_batch_key" UNIQUE ("postingBatchId"),
  CONSTRAINT "agent_deposit_org_request_key" UNIQUE ("organizationId", "requestKey"),
  CONSTRAINT "agent_deposit_evidence_ck" CHECK ("amount" > 0 AND btrim("reason") <> '' AND btrim("requestKey") <> ''),
  CONSTRAINT "agent_deposit_sale_fk" FOREIGN KEY ("organizationId", "salePostingId") REFERENCES "commercial_agent_sale_postings" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_deposit_evidence_fk" FOREIGN KEY ("evidenceJournalLineId") REFERENCES "journal_entry_lines" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_deposit_journal_fk" FOREIGN KEY ("journalEntryId") REFERENCES "journal_entries" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "agent_deposit_batch_fk" FOREIGN KEY ("postingBatchId") REFERENCES "ledger_posting_batches" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "agent_deposit_sale_time_idx" ON "commercial_agent_deposit_allocations" ("organizationId", "salePostingId", "verifiedAt");

CREATE TABLE "commercial_agent_commission_statements" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "agentId" TEXT NOT NULL,
  "month" DATE NOT NULL,
  "currency" VARCHAR(3) NOT NULL,
  "ratePercent" DECIMAL(7,4) NOT NULL,
  "netSales" DECIMAL(14,2) NOT NULL,
  "commissionAmount" DECIMAL(14,2) NOT NULL,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sourceEvidence" JSONB NOT NULL,
  CONSTRAINT "agent_commission_org_agent_month_key" UNIQUE ("organizationId", "agentId", "month"),
  CONSTRAINT "agent_commission_amounts_ck" CHECK ("ratePercent" BETWEEN 0 AND 100 AND "netSales" >= 0 AND "commissionAmount" BETWEEN 0 AND "netSales" AND EXTRACT(DAY FROM "month") = 1),
  CONSTRAINT "agent_commission_agent_fk" FOREIGN KEY ("organizationId", "agentId") REFERENCES "commercial_agents" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "agent_commission_org_month_idx" ON "commercial_agent_commission_statements" ("organizationId", "month");

COMMIT;
