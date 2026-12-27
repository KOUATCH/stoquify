// Read only inside the site auditor's scoped, repeatable-read transaction.
// The clean trial has one full collection and one full voucher. Corrections
// and reversals belong in a separate drill, never in these original totals.
const { isDeepStrictEqual } = require("node:util")
const { createHash } = require("node:crypto")

const chain = `
SELECT s."submittedById" AS cashier, s."reviewedById" AS reviewer, s."stockEventId",
  cs.id AS statement, sp."taxEvidenceReference" AS "taxRef",
  sp.id AS sale, sp."journalEntryId" AS "saleEntry", sp."postingBatchId" AS "saleBatch",
  sp."agentReceivableAccountId" AS receivable, sp."depositClearingAccountId" AS clearing,
  sp."grossAmount"::text AS gross, sp."netAmount"::text AS net,
  sp."taxAmount"::text AS tax, sp."costAmount"::text AS "costOfSales",
  s."reviewedAt" IS NOT NULL AND sp.currency = s.currency AND sp."grossAmount" = s."salesTotal"
    AND sp."grossAmount" = s."declaredCash" AND sp."grossAmount" = s."countedCash"
    AND sp."grossAmount" = sp."taxAmount" + sp."netAmount" AND sp."netAmount" > 0
    AND sp."costAmount" > 0 AND sp."taxAmount" >= 0 AND btrim(sp."taxEvidenceReference") <> '' AS "saleValid",
  d.id AS allocation, d."journalEntryId" AS "depositEntry", d."postingBatchId" AS "depositBatch",
  d."evidenceJournalLineId", d."verifiedById" AS "depositVerifier", d.amount::text AS verified,
  to_char(d."verifiedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt",
  r.id AS "receiptEntry", r."createdById" AS "receiptPreparer", r."postedById" AS "receiptPoster",
  d.currency = s.currency AND d.amount = sp."grossAmount" AND upper(btrim(r.reference)) = upper($6)
    AND s."cashReceiptReference" = $6 AND r."entryDate" >= s."businessDate"
    AND r."postedAt" <= d."verifiedAt" AND d."verifiedAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    AND 1 = (SELECT count(*) FROM commercial_agent_deposit_allocations a
      WHERE a."organizationId" = s."organizationId" AND a."salePostingId" = sp.id) AS "receiptValid",
  cs."createdById" AS calculator, cs."ratePercent"::text AS "ratePercent", cs."sourceEvidence",
  cs."createdAt" AS "calculatedAt", ac."createdAt" AS "accrualRequestedAt",
  ac."reviewedAt" AS "accrualApprovedAt", pay."createdAt" AS "paymentRequestedAt",
  cs."createdAt" >= bounds.end_at AND ac."createdAt" >= cs."createdAt"
    AND ac."reviewedAt" >= ac."createdAt" AND pay."createdAt" >= ac."reviewedAt"
    AND pay."reviewedAt" >= pay."createdAt" AND pay."reviewedAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    AS "commissionChronology",
  to_char(cs.month, 'YYYY-MM') AS month, org.timezone,
  to_char(bounds.start_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS start,
  to_char(bounds.end_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "end",
  cs.currency = s.currency AND cs."netSales" = sp."netAmount" AND cs."ratePercent" BETWEEN 0 AND 100
    AND cs."commissionAmount" = round(cs."netSales" * cs."ratePercent" / 100, 2)
    AND cs."commissionAmount" > 0 AND cs."commissionAmount" = ac.amount AND ac.amount = pay.amount
    AND cfg."accountingEnabled" AND cfg."setupStatus" = 'READY'
    AND cfg."baseCurrency" = s.currency AND cfg."roundingScale" = 2 AND cfg."roundingMode" = 'HALF_UP'
    AND NOT EXISTS (
      SELECT 1 FROM commercial_agent_settlements other
      JOIN commercial_agent_sale_postings p ON p."settlementId" = other.id AND p."organizationId" = other."organizationId"
      JOIN commercial_agent_deposit_allocations a ON a."salePostingId" = p.id AND a."organizationId" = p."organizationId"
      WHERE other."organizationId" = s."organizationId" AND other."agentId" = s."agentId" AND other.id <> s.id
        AND a."verifiedAt" >= bounds.start_at AND a."verifiedAt" < bounds.end_at
    ) AS "commissionValid",
  ac.id AS accrual, ac."journalEntryId" AS "accrualEntry", ac.amount::text AS accrued,
  ac."requestedById" AS "commissionPreparer", ac."reviewedById" AS "commissionApprover",
  ac.fields->>'expenseAccountId' AS expense, ac.fields->>'payableAccountId' AS payable,
  pay.id AS payment, pay."journalEntryId" AS "paymentEntry", pay.amount::text AS paid,
  to_char(pay."reviewedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "paidAt",
  pay.fields->>'cashAccountId' AS "cashAccount", pay."paymentReference" AS "voucherRef",
  pay."paymentReference" = $7 AND pay.fields->>'paymentReference' = $7
    AND pay.fields->>'payableAccountId' = ac.fields->>'payableAccountId'
    AND ac."requestedById" = pay."requestedById" AND ac."reviewedById" = pay."reviewedById"
    AND ac.revision < pay.revision AND btrim(ac."reviewEvidence") <> '' AND btrim(pay."reviewEvidence") <> '' AS "voucherValid",
  NOT EXISTS (SELECT 1 FROM commercial_agent_finance_controls fc WHERE fc."organizationId" = s."organizationId"
    AND (fc."salePostingId" = sp.id OR fc."statementId" = cs.id) AND fc.id NOT IN (ac.id, pay.id)
    AND fc.status <> 'REJECTED')
    AND NOT EXISTS (SELECT 1 FROM commercial_agent_changes ch WHERE ch."organizationId" = s."organizationId"
      AND ch."settlementId" = s.id AND ch.status <> 'REJECTED')
    AND NOT EXISTS (SELECT 1 FROM commercial_agent_reversals rv WHERE rv."organizationId" = s."organizationId"
      AND rv."settlementId" = s.id AND rv.status <> 'REJECTED') AS "unchanged"
FROM commercial_agent_settlements s
JOIN organizations org ON org.id = s."organizationId"
JOIN organization_accounting_settings cfg ON cfg."organizationId" = org.id
JOIN commercial_agent_sale_postings sp ON sp."settlementId" = s.id AND sp."organizationId" = org.id
JOIN commercial_agent_deposit_allocations d ON d."salePostingId" = sp.id AND d."organizationId" = org.id
JOIN journal_entry_lines l ON l.id = d."evidenceJournalLineId" AND l."organizationId" = org.id
JOIN journal_entries r ON r.id = l."journalEntryId" AND r."organizationId" = org.id
JOIN commercial_agent_commission_statements cs ON cs."organizationId" = org.id AND cs."agentId" = s."agentId"
  AND cs.month = date_trunc('month', (d."verifiedAt" AT TIME ZONE 'UTC') AT TIME ZONE org.timezone)::date
CROSS JOIN LATERAL (SELECT (cs.month::timestamp AT TIME ZONE org.timezone) AT TIME ZONE 'UTC' AS start_at,
  ((cs.month + interval '1 month') AT TIME ZONE org.timezone) AT TIME ZONE 'UTC' AS end_at) bounds
JOIN commercial_agent_finance_controls ac ON ac."statementId" = cs.id AND ac."organizationId" = org.id
  AND ac.operation = 'ACCRUE' AND ac.status = 'APPROVED'
JOIN commercial_agent_finance_controls pay ON pay."statementId" = cs.id AND pay."organizationId" = org.id
  AND pay.operation = 'PAY' AND pay.status = 'APPROVED'
WHERE s."organizationId" = $1 AND s.id = $2 AND s."agentId" = $3 AND s."locationId" = $4
  AND s.currency = $5 AND s.status = 'APPROVED' AND NOT s."isCancelled" AND s."replacesId" IS NULL
LIMIT 2`

const postings = `
SELECT j.id, j."sourceType", j."sourceId", j."postingPurpose", j."postingBatchId", j."postedById",
  book.type AS book, b.metadata, l.id AS line, l."accountId" AS account, l."locationId",
  a.type, a."mappingKey", a."normalBalance", l.debit::text, l.credit::text,
  j.status = 'POSTED' AND j."postedAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    AND j."reversedAt" IS NULL AND j."reversalOfEntryId" IS NULL AND j.currency = $3
    AND NOT EXISTS (SELECT 1 FROM journal_entries rev WHERE rev."organizationId" = j."organizationId"
      AND rev."reversalOfEntryId" = j.id)
    AND b.status = 'POSTED' AND b."postedAt" IS NOT NULL AND b."reversedAt" IS NULL
    AND b."periodId" = j."periodId" AND b."sourceId" = j."sourceId" AND b."sourceType" = j."sourceType"
    AND b."postingPurpose" = j."postingPurpose" AND j."entryDate" BETWEEN p."startDate" AND p."endDate"
    AND EXISTS (SELECT 1 FROM accounting_source_links x WHERE x."organizationId" = j."organizationId"
      AND x."journalEntryId" = j.id AND x."postingBatchId" = b.id
      AND x."sourceType" = j."sourceType" AND x."sourceId" = j."sourceId")
    AND l.currency = $3 AND l."exchangeRate" = 1 AND l."baseDebit" = l.debit AND l."baseCredit" = l.credit
    AND l."customerId" IS NULL AND l."supplierId" IS NULL AND l."itemId" IS NULL
    AND a."organizationId" = j."organizationId" AND (a.currency IS NULL OR a.currency = $3) AS valid
FROM journal_entries j
JOIN ledger_posting_batches b ON b.id = j."postingBatchId" AND b."organizationId" = j."organizationId"
JOIN journals book ON book.id = j."journalId" AND book."organizationId" = j."organizationId"
JOIN accounting_periods p ON p.id = j."periodId" AND p."organizationId" = j."organizationId"
JOIN journal_entry_lines l ON l."journalEntryId" = j.id AND l."organizationId" = j."organizationId"
LEFT JOIN chart_of_accounts a ON a.id = l."accountId"
WHERE j."organizationId" = $1 AND j.id = ANY($2::text[])`

// Match the immutable evidence generated by commercial-agent-commission.ts.
function proofMatches(r, input) {
  return isDeepStrictEqual(r.sourceEvidence, {
    version: 1, earningBasis: "FULL_VERIFIED_GROSS_COLLECTION", currency: input.currency, timezone: r.timezone,
    start: r.start, end: r.end, roundingMode: "HALF_UP", roundingScale: 2, ratePercent: r.ratePercent,
    lines: [{
      salePostingId: r.sale, settlementId: input.settlementId, journalEntryId: r.saleEntry,
      postingBatchId: r.saleBatch, grossAmount: r.gross, netAmount: r.net, taxAmount: r.tax, verifiedAt: r.verifiedAt,
      allocations: [{ id: r.allocation, evidenceJournalLineId: r.evidenceJournalLineId, journalEntryId: r.depositEntry,
        postingBatchId: r.depositBatch, amount: r.verified, verifiedAt: r.verifiedAt }],
    }],
  })
}

async function readFinance(client, input) {
  const { organizationId, settlementId, agentId, salesPointId, currency, receiptRef, voucherRef } = input
  const result = await client.query(chain, [organizationId, settlementId, agentId, salesPointId, currency, receiptRef, voucherRef])
  if (result.rows.length !== 1) return { blockers: ["finance.chain"], facts: {} }
  const r = result.rows[0]
  const blockers = []
  const check = (condition, code) => { if (!condition) blockers.push("finance." + code) }
  check(r.saleValid, "sale")
  check(r.unchanged, "changed")
  check(r.receiptValid, "receipt")
  check(r.commissionValid && proofMatches(r, input), "commission")
  check(r.commissionChronology, "commissionChronology")
  check(r.voucherValid, "voucher")
  const receiptRoles = [r.cashier, r.receiptPreparer, r.receiptPoster, r.depositVerifier]
  check(receiptRoles.every(Boolean) && new Set(receiptRoles).size === 4 && r.reviewer && r.cashier !== r.reviewer &&
    r.commissionApprover && ![r.commissionPreparer, r.calculator].includes(r.commissionApprover), "independence")

  const ids = [r.saleEntry, r.receiptEntry, r.depositEntry, r.accrualEntry, r.paymentEntry]
  const { rows } = await client.query(postings, [organizationId, ids, currency])
  const journalCount = new Set(rows.map(l => l.id)).size
  check(journalCount === 5 && rows.every(l => l.valid), "journals")
  const [sale, receipt, deposit, accrual, payment] = ids.map(id => rows.filter(l => l.id === id))
  const expected = (lines, type, source, purpose, legs) => lines.length === legs.length &&
    lines[0].sourceType === type && lines[0].sourceId === source && lines[0].postingPurpose === purpose &&
    new Set(lines.map(l => l.account)).size === legs.length &&
    legs.every(([account, debit, credit]) => lines.some(l => l.account === account && l.debit === debit && l.credit === credit))
  const zero = "0.00"
  const accounts = sale[0]?.metadata?.accounts ?? {}
  check(expected(sale, "COMMERCIAL_AGENT_SETTLEMENT", settlementId, "SALES_INVOICE", [
    [r.receivable, r.gross, zero], [accounts.salesRevenueAccountId, zero, r.net],
    ...(r.tax === zero ? [] : [[accounts.outputTaxAccountId, zero, r.tax]]),
    [accounts.costOfGoodsSoldAccountId, r.costOfSales, zero], [accounts.inventoryAssetAccountId, zero, r.costOfSales],
  ]) && sale[0].postingBatchId === r.saleBatch && sale[0].metadata?.stockEventId === r.stockEventId &&
    sale.every(l => l.locationId === salesPointId), "saleJournal")
  const cash = receipt.find(l => l.line !== r.evidenceJournalLineId)
  check(cash && expected(receipt, "MANUAL", r.receiptEntry, "MANUAL_JOURNAL", [
    [cash.account, r.verified, zero], [r.clearing, zero, r.verified],
  ]) && cash.type === "ASSET" && cash.normalBalance === "DEBIT" && cash.account !== r.receivable &&
    ((cash.book === "CASH" && cash.mappingKey === "CASH_ON_HAND") || (cash.book === "BANK" && cash.mappingKey === "BANK")) &&
    (cash.locationId === null || cash.locationId === salesPointId) &&
    receipt.some(l => l.line === r.evidenceJournalLineId && l.account === r.clearing && l.locationId === salesPointId &&
      l.type === "LIABILITY" && l.normalBalance === "CREDIT"), "receiptJournal")
  check(expected(deposit, "COMMERCIAL_AGENT_DEPOSIT", r.allocation, "PAYMENT_RECEIPT", [
    [r.clearing, r.verified, zero], [r.receivable, zero, r.verified],
  ]) && deposit[0].postingBatchId === r.depositBatch && deposit[0].postedById === r.depositVerifier &&
    deposit.every(l => l.locationId === salesPointId), "depositJournal")
  check(expected(accrual, "COMMERCIAL_AGENT_CONTROL", r.accrual + ":ACCRUAL", "ADJUSTMENT", [
    [r.expense, r.accrued, zero], [r.payable, zero, r.accrued],
  ]) && expected(payment, "COMMERCIAL_AGENT_CONTROL", r.payment + ":PAYMENT", "ADJUSTMENT", [
    [r.payable, r.paid, zero], [r.cashAccount, zero, r.paid],
  ]) && [...accrual, ...payment].every(l => l.postedById === r.commissionApprover && l.metadata?.agentId === agentId) &&
    payment.some(l => l.account === r.cashAccount && ["CASH_ON_HAND", "BANK"].includes(l.mappingKey)), "commissionJournals")

  const { gross, net, tax, costOfSales, verified, accrued, paid, ratePercent, month,
    receiptPreparer, receiptPoster, depositVerifier, commissionPreparer, commissionApprover } = r
  // A replacement source can have the same amount. Bind every line in stable ID order.
  rows.sort((a, b) => a.line < b.line ? -1 : a.line > b.line ? 1 : 0)
  const evidenceSha256 = createHash("sha256").update(JSON.stringify([r, rows])).digest("hex")
  return { blockers, facts: { gross, net, tax, costOfSales, verified, accrued, paid, ratePercent, month,
    receiptPreparer, receiptPoster, depositVerifier, commissionPreparer, commissionApprover, voucherRef: r.voucherRef,
    taxRef: r.taxRef, verifiedAt: r.verifiedAt, paidAt: r.paidAt, journalCount, evidenceSha256 } }
}

module.exports = { readFinance }
