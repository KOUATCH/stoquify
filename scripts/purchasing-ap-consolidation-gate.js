const fs = require("fs")
const path = require("path")
const { writeGeneratedReportFile } = require("./generated-report-writer")

const DEFAULT_JSON_OUT = "what-next/purchasing-ap-consolidation-readiness.json"
const DEFAULT_MARKDOWN_OUT = "what-next/purchasing-ap-consolidation-readiness.md"

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    mode: "report",
    root: process.cwd(),
    out: DEFAULT_MARKDOWN_OUT,
    jsonOut: DEFAULT_JSON_OUT,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === "--mode") options.mode = argv[++index]
    else if (value === "--root") options.root = argv[++index]
    else if (value === "--out") options.out = argv[++index]
    else if (value === "--json-out") options.jsonOut = argv[++index]
    else throw new Error("Unknown argument: " + value)
  }

  if (!["report", "fail"].includes(options.mode)) throw new Error("Unsupported mode: " + options.mode)
  return options
}

function read(root, relativePath) {
  const target = path.join(root, relativePath)
  return fs.existsSync(target) ? fs.readFileSync(target, "utf8") : ""
}

function markersInOrder(source, markers) {
  let cursor = -1
  for (const marker of markers) {
    cursor = source.indexOf(marker, cursor + 1)
    if (cursor < 0) return false
  }
  return true
}

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  if (start < 0) return ""
  const end = source.indexOf(endMarker, start + startMarker.length)
  return end < 0 ? source.slice(start) : source.slice(start, end)
}

function buildPurchasingAPReadiness(root = process.cwd(), options = {}) {
  const purchaseOrder = read(root, "services/purchase-order/purchase-order.service.ts")
  const purchaseApproval = read(root, "services/purchase-order/purchase-order-approval.ts")
  const inventoryStockEvent = read(root, "services/inventory/inventory-stock-event.service.ts")
  const purchaseReceivingPostgresTests = read(
    root,
    "services/purchase-order/__tests__/purchase-receiving.postgres.test.ts",
  )
  const apControl = read(root, "services/purchasing/ap-control.service.ts")
  const apActions = read(root, "actions/purchasing/ap-control.actions.ts")
  const invoiceApprovalActions = read(root, "actions/purchasing/invoice-approval.actions.ts")
  const invoiceApprovalService = read(root, "services/purchasing/invoice-approval.service.ts")
  const invoicePostingAuthority = read(root, "services/purchasing/invoice-ledger-recovery-authority.ts")
  const apActionTests = read(root, "actions/purchasing/__tests__/ap-control.actions.test.ts")
  const apServiceTests = read(root, "services/purchasing/__tests__/ap-control.service.test.ts")
  const hardDeleteGate = read(root, "scripts/hard-delete-gate.js")
  const assurance = read(root, "services/assurance/assurance-registry.service.ts")
  const packageJson = read(root, "package.json")
  const applyInventoryReceiptSection = section(
    purchaseOrder,
    "async function applyInventoryReceipt",
    "// ── DTO transformer",
  )
  const receiptSection = section(
    purchaseOrder,
    "export async function receiveItems",
    "function inspectionResolutionPayloadHash",
  )
  const inspectionResolutionSection = section(
    purchaseOrder,
    "export async function resolveGoodsReceiptInspection",
    "export async function bulkUpdateStatus",
  )
  const goodsReceiptStockSection = section(
    inventoryStockEvent,
    "export async function postGoodsReceiptStock(",
    "export async function prepareGoodsReceiptStockCorrectionInTx(",
  )
  const apPostingSection = section(
    apControl,
    "async function createAPLedgerPosting",
    "async function queueOutboundSupplierPaymentReconciliation",
  )
  const invoiceApprovalActionSection = section(apActions, "const approveAndPostInvoice", "const requestBankChange")
  const purchaseApprovalSection = section(purchaseOrder, "export async function approvePurchaseOrder", "export async function cancelPurchaseOrder")
  const makerCheckerSection = section(purchaseApproval, "export function assertPurchaseApprovalOrder", "export async function purchaseApprovalAuthority")
  const confirmInvoiceSection = section(invoiceApprovalService, "export async function confirmInvoiceApproval", "export async function loadInvoiceApprovalSources")
  // Both receiving entry points must preserve a caller transaction, or own one.
  const receiptTransaction = "client ? work(client) : db.$transaction(work, { timeout: 15000 })"

  const checks = [
    {
      id: "purchase_order_maker_checker",
      ready:
        /import\s*\{[^}]*\bassertPurchaseApprovalOrder\b[^}]*\}\s*from\s*["']\.\/purchase-order-approval["']/.test(purchaseOrder) &&
        makerCheckerSection.includes('if (!order.createdById || order.createdById === actorId) throw new BusinessRuleError(') &&
        makerCheckerSection.includes('"SOD_VIOLATION"') &&
        markersInOrder(purchaseApprovalSection, [
          "db.$transaction(async (tx)",
          "assertPurchaseApprovalOrder(po, approvedById)",
          "tx.purchaseOrder.update(",
          'action: "APPROVE_PURCHASE_ORDER"',
        ]),
    },
    {
      id: "goods_receipt_atomic_stock_posting",
      ready:
        markersInOrder(applyInventoryReceiptSection, [
          "await postGoodsReceiptStock(",
          "idempotencyKey:",
          "tx,",
        ]) &&
        markersInOrder(receiptSection, [
          receiptTransaction,
          "await transaction(async (tx)",
          "FOR UPDATE",
          "idempotencyKey: input.idempotencyKey",
          "tx.goodsReceipt.create(",
          "tx.goodsReceiptLine.create(",
          "tx.purchaseOrderLine.updateMany(",
          "await applyInventoryReceipt(tx,",
        ]) &&
        receiptSection.includes('"organizationId" = ${input.organizationId}') &&
        markersInOrder(inspectionResolutionSection, [
          receiptTransaction,
          "await transaction(async (tx)",
          'FROM "goods_receipts"',
          '"organizationId" = ${input.organizationId}',
          "FOR UPDATE",
          'FROM "purchase_orders"',
          '"organizationId" = ${input.organizationId}',
          "FOR UPDATE",
          "tx.goodsReceiptInspectionResolution.create(",
          "tx.goodsReceipt.update(",
          "await createReceiptRecognitionSourceInTx(tx,",
          "tx.purchaseOrderLine.updateMany(",
          "await applyInventoryReceipt(tx,",
        ]) &&
        markersInOrder(goodsReceiptStockSection, [
          "await readReceiptRecognitionSource(client,",
          "source.sourceHash !== input.documentHash",
          "return postInventoryStockEvent(",
          "client,",
        ]) &&
        inventoryStockEvent.includes("if (hasTransaction(client)) return client.$transaction(run)") &&
        inventoryStockEvent.includes("return run(client)") &&
        purchaseReceivingPostgresTests.includes(
          'it("commits receipt evidence, ordered quantity, and stock posting as one unit"',
        ) &&
        purchaseReceivingPostgresTests.includes(
          'it("rolls back receipt evidence and ordered quantity when stock posting fails"',
        ) &&
        purchaseReceivingPostgresTests.includes(
          'it("rolls back held receipt release when stock posting fails"',
        ) &&
        purchaseReceivingPostgresTests.includes(
          'it("holds failed inspection stock and releases it exactly once through authorized resolution"',
        ),
    },
    {
      id: "evidence_preserving_line_cleanup",
      ready:
        purchaseOrder.includes("Cannot replace purchase order lines after receipt or invoice evidence exists.") &&
        hardDeleteGate.includes('delegate === "purchaseOrderLine"') &&
        hardDeleteGate.includes('classification: "DRAFT_CLEANUP"'),
    },
    {
      id: "supplier_invoice_maker_checker",
      ready:
        apActions.includes("prepareSupplierInvoiceAction") &&
        apActions.includes("postSupplierInvoiceAction") &&
        invoiceApprovalActionSection.includes("freshAuth: true") &&
        // The legacy action intentionally cannot bypass reviewed-revision approval.
        !/\bapproveSupplierInvoice\s*\(/.test(invoiceApprovalActionSection) &&
        invoiceApprovalActionSection.includes('return { success: false as const, data: null, error: "Review the current invoice before submitting its approval.", code: "REVIEW_REQUIRED" as const, status: 422 as const }') &&
        invoiceApprovalActions.includes('requirePermission("purchasing.ap.invoice.approve"') &&
        invoiceApprovalActions.includes("const { claims } = await requireSession()") &&
        invoiceApprovalActions.includes("if (claims.userId !== actor.userId || claims.tenantId !== actor.orgId) throw new ForbiddenError(") &&
        invoiceApprovalActions.includes("return { organizationId: actor.orgId, actorId: actor.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }") &&
        invoiceApprovalActions.includes("await confirmInvoiceApproval(command, await scope())") &&
        invoicePostingAuthority.includes('const permission = workflow === "approval" ? "purchasing.ap.invoice.approve" : "purchasing.ap.invoice.post"') &&
        invoicePostingAuthority.includes('!hasRbacPermission(permissions, permission)') &&
        invoicePostingAuthority.includes("id: scope.sessionId, token: scope.sessionToken, userId: scope.actorId, expiresAt: { gt: now }") &&
        invoicePostingAuthority.includes('if (!session) throw new ForbiddenError(') &&
        invoicePostingAuthority.includes('session.assuranceOrganizationId === scope.organizationId && session.assuranceMethod === "password"') &&
        invoicePostingAuthority.includes("session.assuranceLevel >= 1 && session.assuranceVerifiedAt != null && session.assuranceVerifiedAt <= now") &&
        invoicePostingAuthority.includes("now.getTime() - session.assuranceVerifiedAt.getTime() <= 300000") &&
        invoicePostingAuthority.includes('if (operation === "submit" && !fresh) throw new BusinessRuleError(') &&
        invoicePostingAuthority.includes('"FRESH_AUTH_REQUIRED"') &&
        invoiceApprovalService.includes("db.$transaction(work, { timeout: 20000, isolationLevel: Prisma.TransactionIsolationLevel.Serializable })") &&
        markersInOrder(confirmInvoiceSection, [
          "return transaction(async tx => {",
          'await invoicePostingAuthority(tx, scope, "submit", "approval")',
          "if (p.preview.revision !== command.expectedRevision) throw new ConflictError(",
          "if (p.preview.blockers.length) throw new BusinessRuleError(",
          "await approveSupplierInvoice({ organizationId: scope.organizationId, supplierInvoiceId: command.invoiceId, approvedById: scope.actorId }, tx)",
        ]) &&
        apControl.includes("export async function approveSupplierInvoice") &&
        apControl.includes("Supplier invoice posting requires an independent approver.") &&
        apControl.includes("tx.supplierInvoice.updateMany(") &&
        apControl.includes("makerCheckerVerified: true") &&
        apActionTests.includes("fails closed before invoice posting when fresh authentication is unavailable") &&
        apServiceTests.includes("rejects a supplier invoice when maker and approver are the same actor"),
    },
    {
      id: "supplier_invoice_receipt_and_variance_controls",
      ready:
        apControl.includes("tx.goodsReceiptLine.findFirst(") &&
        apControl.includes("Supplier invoice quantity exceeds received and uninvoiced goods.") &&
        apControl.includes("const requiresMatchException = varianceAmount.gt(0)") &&
        apControl.includes("EXACT_THREE_WAY_MATCH_EXCEPTION_POLICY_VERSION") &&
        apControl.includes("Supplier invoice posting is blocked until its exact-match variance has an approved active exception.") &&
        apControl.includes("status: SupplierInvoiceMatchExceptionStatus.APPROVED") &&
        apControl.includes("expiresAt: { gt: approvalAt }") &&
        apActions.includes('permission: "purchasing.ap.match.review"') &&
        apServiceTests.includes("blocks disputed invoice posting without an approved active exception"),
    },
    {
      id: "supplier_invoice_three_way_match_evidence",
      ready:
        apControl.includes("tx.threeWayMatch.create(") &&
        apControl.includes("ThreeWayMatchStatus.MATCHED") &&
        apControl.includes("threeWayMatchId: match.id"),
    },
    {
      id: "ap_ledger_source_and_audit_proof",
      ready:
        apPostingSection.includes("createLedgerPostingBatch(") &&
        apPostingSection.includes("tx.journalEntry.create(") &&
        apPostingSection.includes("linkAccountingSource(") &&
        apPostingSection.includes('action: "PURCHASING_AP_LEDGER_POSTED"'),
    },
    {
      id: "ap_posting_close_invalidation",
      ready:
        markersInOrder(apPostingSection, [
          "linkAccountingSource(",
          "tx.ledgerAuditEvent.create(",
          "recordPostedJournalCloseInvalidationInTx(",
        ]) &&
        apPostingSection.includes("journalEntryId: journalEntry.id") &&
        apPostingSection.includes("periodId: input.periodId") &&
        apPostingSection.includes("correlationId: postedBatch.id"),
    },
    {
      id: "supplier_payment_maker_checker",
      ready:
        apControl.includes("approveSupplierPaymentWithControls") &&
        apControl.includes("releaseSupplierPaymentWithControls") &&
        apControl.includes("A separate approver is required before approving supplier payments.") &&
        apControl.includes("A separate releaser is required from the supplier payment approver before release."),
    },
    {
      id: "supplier_destination_and_reconciliation_controls",
      ready:
        apControl.includes("SupplierBankAccountStatus.APPROVED") &&
        apControl.includes("Payment is blocked while a supplier bank change is pending approval.") &&
        apControl.includes("queueOutboundSupplierPaymentReconciliation(tx,"),
    },
    {
      id: "assurance_and_policy_wiring",
      ready:
        assurance.includes('"purchasing_ap.po_approval_receipt_trace.required"') &&
        assurance.includes('"purchasing_ap.goods_receipt_stock_movement.required"') &&
        assurance.includes('"purchasing_ap.supplier_invoice_three_way_match.required"') &&
        assurance.includes('"purchasing_ap.supplier_invoice_posting_proof.required"') &&
        assurance.includes('"purchasing_ap.released_payment_evidence.required"') &&
        assurance.includes('"purchasing_ap.supplier_bank_pending_release.blocked"') &&
        packageJson.includes('"purchasing:ap:gate"') &&
        packageJson.includes("npm run purchasing:ap:gate"),
    },
  ]

  const blockers = checks.filter((check) => !check.ready).map((check) => check.id)
  return {
    summary: {
      generatedAt: new Date().toISOString(),
      mode: options.mode || "report",
      status: blockers.length ? "blocked" : "ready",
      checkCount: checks.length,
      readyCount: checks.filter((check) => check.ready).length,
      blockerCount: blockers.length,
    },
    checks,
    blockers,
  }
}

function gateResultForReport(report, mode = "report") {
  return {
    status: report.summary.status,
    exitCode: mode === "fail" && report.blockers.length ? 1 : 0,
  }
}

function renderMarkdown(report) {
  const lines = [
    "# Purchasing AP Consolidation Readiness Gate",
    "",
    "Generated: " + report.summary.generatedAt,
    "Mode: " + report.summary.mode,
    "Status: " + report.summary.status,
    "",
    "## Summary",
    "",
    "- Checks ready: " + report.summary.readyCount + "/" + report.summary.checkCount,
    "- Blockers: " + report.summary.blockerCount,
    "",
    "## Checks",
    "",
    ...report.checks.map((check) => "- " + (check.ready ? "ready" : "blocked") + ": " + check.id),
    "",
    "## Blockers",
    "",
    ...(report.blockers.length ? report.blockers.map((blocker) => "- " + blocker) : ["- None"]),
    "",
    "## Safety",
    "",
    "- This gate is static and read-only.",
    "- It does not post inventory, journals, invoices, or supplier payments.",
    "- It verifies internal control seams, not supplier, bank, tax, or statutory certification.",
  ]
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10)
}

function writeReport(root, options, report) {
  const jsonTarget = path.resolve(root, options.jsonOut)
  const markdownTarget = path.resolve(root, options.out)
  writeGeneratedReportFile(jsonTarget, JSON.stringify(report, null, 2) + String.fromCharCode(10), "utf8")
  writeGeneratedReportFile(markdownTarget, renderMarkdown(report), "utf8")
}

if (require.main === module) {
  try {
    const options = parseArgs()
    const root = path.resolve(options.root)
    const report = buildPurchasingAPReadiness(root, options)
    writeReport(root, options, report)
    console.log(renderMarkdown(report))
    process.exitCode = gateResultForReport(report, options.mode).exitCode
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = {
  buildPurchasingAPReadiness,
  gateResultForReport,
  markersInOrder,
  parseArgs,
  renderMarkdown,
  section,
}
