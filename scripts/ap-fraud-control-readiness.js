const fs = require("fs")
const ts = require("typescript")
const path = require("path")
const { writeGeneratedReportFile } = require("./generated-report-writer")

const DEFAULT_JSON_OUT = "what-next/ap-fraud-control-readiness.json"
const DEFAULT_MARKDOWN_OUT = "what-next/ap-fraud-control-readiness.md"
const VALID_MODES = new Set(["report", "warn", "fail"])

function parseArgs(argv = process.argv) {
  const args = { mode: "report", out: DEFAULT_MARKDOWN_OUT, jsonOut: DEFAULT_JSON_OUT }
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--mode") args.mode = argv[++index] || "report"
    else if (arg === "--out") args.out = argv[++index] || DEFAULT_MARKDOWN_OUT
    else if (arg === "--json-out") args.jsonOut = argv[++index] || DEFAULT_JSON_OUT
    else if (arg === "--root") args.root = argv[++index]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!VALID_MODES.has(args.mode)) throw new Error(`Unsupported mode: ${args.mode}`)
  return args
}

function readFile(root, relativePath) {
  try {
    return fs.readFileSync(path.join(root, relativePath), "utf8")
  } catch {
    return ""
  }
}

function includesAll(source, needles) {
  return needles.every((needle) => source.includes(needle))
}

function makeCheck({ id, title, risk, files, ready, evidence, missing, recommendation }) {
  const status = ready ? "ready" : "gap"
  return {
    id,
    title,
    risk,
    status,
    files,
    evidence: ready ? evidence : [],
    missing: ready ? [] : missing,
    recommendation: ready ? null : recommendation,
  }
}

function buildAPFraudControlReadiness(root = process.cwd(), options = {}) {
  const mode = options.mode || "report"
  const actions = readFile(root, "actions/purchasing/ap-control.actions.ts")
  const service = readFile(root, "services/purchasing/ap-control.service.ts")
  const schemas = readFile(root, "services/purchasing/ap-control.schemas.ts")
  const sensitiveActions = readFile(root, "services/controls/sensitive-action.service.ts")
  const permissions = readFile(root, "config/permissions.ts")
  const rbac = readFile(root, "lib/security/rbac-permissions.ts")
  const actionTests = readFile(root, "actions/purchasing/__tests__/ap-control.actions.test.ts")
  const serviceTests = readFile(root, "services/purchasing/__tests__/ap-control.service.test.ts")
  const sensitiveActionTests = readFile(root, "services/controls/__tests__/sensitive-action.service.test.ts")
  const packageJson = readFile(root, "package.json")

  // Scope action markers to the protected handler. Other handlers in the file
  // must not supply a missing tenant guard or fresh-auth check.
  function declaration(text, name) {
    const file = ts.createSourceFile("ap.ts", text, ts.ScriptTarget.Latest, true)
    if (file.parseDiagnostics.length) return ""
    const matches = []
    for (const statement of file.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) matches.push(statement)
      if (ts.isVariableStatement(statement)) {
        for (const item of statement.declarationList.declarations) {
          if (ts.isIdentifier(item.name) && item.name.text === name) matches.push(item)
        }
      }
    }
    if (matches.length !== 1) return ""
    // Ignore comments while preserving the literal content of strings.
    const tokens = []
    function collect(node) {
      const children = node.getChildren(file)
      if (children.length) children.forEach(collect)
      else tokens.push(node.getText(file))
    }
    collect(matches[0])
    return tokens.join("")
  }
  function contains(body, markers) {
    return includesAll(body, markers.map(marker => marker.replace(/\s+/g, "")))
  }
  const bank = readFile(root, "services/purchasing/supplier-bank-workbench.service.ts")
  const approval = readFile(root, "services/purchasing/payment-request.service.ts")
  const release = readFile(root, "services/purchasing/payment-release.service.ts")
  const authority = readFile(root, "services/purchasing/payment-request-authority.ts")
  const executionTests = readFile(root, "services/purchasing/__tests__/payment-release-evidence.test.ts")
  const routeTests = readFile(root, "services/purchasing/__tests__/payment-method-eligibility.postgres.test.ts")
  const bankTests = readFile(root, "services/purchasing/__tests__/supplier-bank-workbench.postgres.test.ts")
  const bankScope = contains(declaration(actions, "bankScope"), [
    "claims.userId !== ctx.userId", "claims.tenantId !== ctx.orgId", "throw new ForbiddenError()",
    "organizationId: ctx.orgId, actorId: ctx.userId", "sessionId: claims.sessionId, sessionToken: claims.sessionToken",
  ])
  const paymentScope = [
    "freshAuth: true", 'tenantGuard: "handler-derived"', "if (!ctx.freshAuth) throw",
    "organizationId: ctx.orgId, actorId: ctx.userId",
    "sessionId: ctx.freshAuth.claims.sessionId, sessionToken: ctx.freshAuth.claims.sessionToken",
  ]
  const freshPayment = includesAll(authority, [
    'moduleSlug: "purchasing"', 'mode: "enforce"', "if (!access.allowed) throw",
    'hasRbacPermission(permissions, `purchasing.ap.payment.${kind}`)',
    "id: scope.sessionId, token: scope.sessionToken, userId: scope.actorId",
    "session.assuranceOrganizationId === scope.organizationId", "if (commit && !fresh) throw",
  ])
  const checks = [
    makeCheck({
      id: "supplier-bank-request.action-boundary",
      title: "Supplier bank change request uses tenant and actor from protected action context",
      risk: "high",
      files: [
        "actions/purchasing/ap-control.actions.ts",
        "services/purchasing/supplier-bank-workbench.service.ts",
        "services/purchasing/ap-control.schemas.ts",
        "actions/purchasing/__tests__/ap-control.actions.test.ts",
      ],
      ready: bankScope && contains(declaration(actions, "requestBankChange"), [
        'permission: "purchasing.supplier.bank.request"', 'tenantGuard: "handler-derived"',
        "organizationId: ctx.orgId", "requestedById: ctx.userId", "await requireSession()",
        "submitSupplierBankChange(parsed, bankScope(ctx, claims))",
      ]) && contains(declaration(actions, "requestSupplierBankChangeAction"), ["return requestBankChange(input)"]) && includesAll(bank, [
        'await authority(tx, scope, "request")', "await requestSupplierBankChange(",
        "organizationId: scope.organizationId, requestedById: scope.actorId",
      ]) && includesAll(schemas, ["requestSupplierBankChangeInputSchema", "requestedById: idSchema"]) &&
        actionTests.includes("injects the requester ID for supplier bank change requests"),
      evidence: [
        "Action requires purchasing.supplier.bank.request.",
        "Action derives organizationId and requestedById from the RBAC context.",
        "Schema keeps request payload explicit before service handling.",
      ],
      missing: ["Protected supplier bank request action or context-derived requester evidence is missing."],
      recommendation: "Keep supplier bank request as maker-side pending workflow; do not apply bank destination changes without approval.",
    }),
    makeCheck({
      id: "supplier-bank-approval.action-boundary",
      title: "Supplier bank approval requires fresh auth and trusted actor controls",
      risk: "critical",
      files: [
        "actions/purchasing/ap-control.actions.ts",
        "services/purchasing/supplier-bank-workbench.service.ts",
        "actions/purchasing/__tests__/ap-control.actions.test.ts",
      ],
      ready: bankScope && contains(declaration(actions, "supplierBankDecision"), [
        "return protect<", 'permission: "purchasing.supplier.bank.approve"', 'tenantGuard: "handler-derived"',
        "freshAuth: true", "if (!ctx.freshAuth) throw", "organizationId: ctx.orgId, approvedById: ctx.userId",
        "decideSupplierBankChange(parsed.changeRequestId, decision, bankScope(ctx, ctx.freshAuth.claims)",
      ]) && contains(declaration(actions, "approveBankChange"), ['supplierBankDecision("approve")']) &&
        contains(declaration(actions, "approveSupplierBankChangeAction"), [
          "return approveBankChange(input)",
      ]) && includesAll(bank, [
        "await authority(tx, scope, decision)", "approvedById: scope.actorId", "actorPermissions: permissions, lastAuthAt",
        "await approveSupplierBankChangeWithControls(input, control, tx)", "session.assuranceOrganizationId === scope.organizationId",
      ]) && includesAll(actionTests, [
        "requires fresh auth before deciding supplier bank changes",
        "delegates supplier bank approval to the AP service with trusted actor controls",
      ]),
      evidence: [
        "Action requires purchasing.supplier.bank.approve.",
        "Fresh authentication is configured before RBAC/service work.",
        "Client-supplied approvedById and organizationId are overwritten with RBAC context values.",
      ],
      missing: ["Fresh-auth action boundary or trusted actor forwarding for supplier bank approval is missing."],
      recommendation: "Route all supplier bank approvals through the protected action and AP control service.",
    }),
    makeCheck({
      id: "supplier-bank-approval.shared-control-policy",
      title: "Supplier bank approval has shared sensitive-action policy",
      risk: "critical",
      files: [
        "services/controls/sensitive-action.service.ts",
        "services/controls/__tests__/sensitive-action.service.test.ts",
        "lib/security/rbac-permissions.ts",
        "config/permissions.ts",
      ],
      ready: includesAll(sensitiveActions, [
        '"supplier.bank-change.approve"',
        'permission: "purchasing.supplier.bank.approve"',
        'riskTier: "critical"',
        "freshAuthMaxAgeSeconds: 300",
        "blockSelfApproval: true",
        "SUPPLIER_BANK_CHANGE_APPROVE_CONTROL",
      ]) && includesAll(sensitiveActionTests, ["blocks self-approval for supplier bank changes"]) &&
        includesAll(rbac, ['"purchasing.supplier.bank.approve": "crit"']) &&
        permissions.includes('"purchasing.supplier.bank.approve"'),
      evidence: [
        "Shared sensitive-action policy marks supplier bank approval critical.",
        "Policy requires fresh auth, self-approval blocking, audit action, and detector signals.",
        "RBAC risk catalog classifies purchasing.supplier.bank.approve as critical.",
      ],
      missing: ["Shared sensitive-action policy for supplier bank approval is incomplete."],
      recommendation: "Keep supplier bank approval in the shared control plane; do not implement local UI-only approval checks.",
    }),
    makeCheck({
      id: "supplier-bank-approval.service-control",
      title: "Supplier bank approval blocks self-approval and writes audit/business evidence",
      risk: "critical",
      files: ["services/purchasing/ap-control.service.ts", "services/purchasing/__tests__/ap-control.service.test.ts"],
      ready: includesAll(service, [
        "approveSupplierBankChangeWithControls",
        'action: "supplier.bank-change.approve"',
        "subjectActorId: change?.requestedById",
        "auditDeniedSensitiveAction",
        "auditAllowedSensitiveAction",
        "A separate approver is required for supplier bank changes.",
        'eventType: "supplier.bank_change.approved"',
        'action: "SUPPLIER_BANK_CHANGE_APPROVED"',
      ]) && includesAll(serviceTests, [
        "audits and blocks supplier bank self-approval in AP service controls",
      ]),
      evidence: [
        "Service loads the requested bank-change subject before sensitive-action evaluation.",
        "Service blocks requester self-approval before bank account mutation.",
        "Allowed approval writes business event and audit evidence inside the service transaction.",
      ],
      missing: ["Supplier bank approval service-level maker-checker or audit evidence is missing."],
      recommendation: "Keep bank destination mutation inside the AP service transaction with audit and business-event evidence.",
    }),
    makeCheck({
      id: "supplier-payment-release.action-boundary",
      title: "Supplier payment release requires fresh auth and trusted actor controls",
      risk: "critical",
      files: [
        "actions/purchasing/ap-control.actions.ts",
        "actions/purchasing/__tests__/ap-control.actions.test.ts",
        "services/purchasing/payment-request-authority.ts",
        "services/purchasing/payment-release.service.ts",
      ],
      ready: freshPayment && contains(declaration(actions, "releasePayment"), [
        ...paymentScope, 'permission: "purchasing.ap.payment.release"', "paymentReleaseCommandSchema.parse(input)",
        "await confirmPaymentRelease(parsed,",
      ]) && contains(declaration(actions, "releaseSupplierPaymentAction"), [
        "return releasePayment(input)",
      ]) && contains(declaration(release, "confirmPaymentRelease"), [
        'await paymentRequestAuthority(tx,scope,"release",true)', "await approved(tx,command.draft.paymentRequestId,scope)",
        "await releaseSupplierPaymentWithControls(", "supplierPaymentId:request.payment.id,releasedById:scope.actorId",
        "actorPermissions:authority.permissions,lastAuthAt:authority.lastAuthAt", "preview.revision!==command.expectedRevision",
      ]) && actionTests.includes("records execution using the authenticated session and reviewed strict command"),
      evidence: [
        "Action requires purchasing.ap.payment.release.",
        "Fresh authentication is configured before RBAC/service work.",
        "Client-supplied approval actors are not forwarded by the release action; the releaser is derived from RBAC context.",
      ],
      missing: ["Fresh-auth action boundary or trusted actor forwarding for supplier payment release is missing."],
      recommendation: "Keep supplier payment release behind protected action and AP control service.",
    }),
    makeCheck({
      id: "supplier-payment-release.shared-control-policy",
      title: "Supplier payment release has shared sensitive-action policy",
      risk: "critical",
      files: [
        "services/controls/sensitive-action.service.ts",
        "services/controls/__tests__/sensitive-action.service.test.ts",
        "lib/security/rbac-permissions.ts",
        "config/permissions.ts",
      ],
      ready: includesAll(sensitiveActions, [
        '"supplier.payment.release"',
        'permission: "purchasing.ap.payment.release"',
        'riskTier: "critical"',
        "freshAuthMaxAgeSeconds: 300",
        "blockSelfApproval: true",
        "SUPPLIER_PAYMENT_RELEASE_CONTROL",
      ]) && includesAll(sensitiveActionTests, ["requires fresh release authority for supplier payments"]) &&
        includesAll(rbac, ['"purchasing.ap.payment.release": "crit"']) &&
        permissions.includes('"purchasing.ap.payment.release"'),
      evidence: [
        "Shared sensitive-action policy marks supplier payment release critical.",
        "Policy requires fresh auth, self-approval blocking, audit action, and detector signals.",
        "RBAC risk catalog classifies purchasing.ap.payment.release as critical.",
      ],
      missing: ["Shared sensitive-action policy for supplier payment release is incomplete."],
      recommendation: "Keep supplier payment release in the shared control plane; do not implement local release overrides.",
    }),
    makeCheck({
      id: "supplier-payment-release.service-control",
      title: "Supplier payment release blocks unsafe release and writes ledger/reconciliation evidence",
      risk: "critical",
      files: [
        "services/purchasing/ap-control.service.ts", "services/purchasing/__tests__/ap-control.service.test.ts",
        "services/purchasing/payment-release.service.ts", "services/purchasing/__tests__/payment-release-evidence.test.ts",
        "services/purchasing/__tests__/supplier-bank-workbench.postgres.test.ts",
        "services/purchasing/__tests__/payment-method-eligibility.postgres.test.ts",
      ],
      ready: includesAll(service, [
        "releaseSupplierPaymentWithControls",
        "await requireSupplierPaymentRouteInTx(tx,", "accountId:settlementRoute.ledgerAccountId",
        "The payment journal no longer credits the approved bank settlement account",
        'action: "supplier.payment.release"',
        "subjectActorId: subject?.requestedById",
        "auditDeniedSensitiveAction",
        "auditAllowedSensitiveAction",
        "A separate approver is required before releasing supplier payments.",
        "A separate releaser is required before releasing supplier payments.",
        "A separate releaser is required from the supplier payment approver before release.",
        "Supplier payment must be approved before release.",
        "Payment is blocked while a supplier bank change is pending approval.",
        "Payment is blocked until the supplier bank destination is approved.",
        'eventType: "supplier.payment.released"',
        "queueOutboundSupplierPaymentReconciliation",
        'action: "SUPPLIER_PAYMENT_RELEASED"',
      ]) && includesAll(release, [
        "await readVerifiedPaymentApproval(", "[request.payment.requestedById,request.payment.approvedById].includes(scope.actorId)",
        "await approvedBankRouteInTx(tx,request,scope.actorId)", "record(existing.payload).commandHash!==commandHash",
        "await recordBusinessEventInTx(", "SUPPLIER_PAYMENT_EXECUTION_RECORDED",
      ]) && includesAll(executionTests, [
        'method:"BANK_TRANSFER"', "verifies distinct request, approval, execution and recording evidence",
        "rejects duplicate execution records",
      ]) && includesAll(routeTests, [
        'for (const method of ["CASH", "BANK_TRANSFER"] as const)',
        "requests, independently approves and records both supported methods",
        'approveFixturePayment(f, "BANK_TRANSFER")', "BANK_SETTLEMENT_AMBIGUOUS", "BANK_SETTLEMENT_UNAVAILABLE",
        "expect(await finances(f)).toEqual(before)", "confirmPaymentRelease(cmd, f.recorder)",
      ]) && includesAll(bankTests, [
        "blocks pending payment operations and replaces the destination without reusing old payment approval",
        "await seedPaymentSettlement(", "previewPaymentRelease(execution, recorder.scope)",
      ]) && includesAll(serviceTests, [
        "audits and blocks supplier payment self-release in AP service controls",
        "blocks supplier payment release by the stored approver",
        "blocks supplier payment release when a bank change is pending",
        "creates approved supplier payment evidence without release side effects",
        "releases approved supplier payments by cash with allocations, event evidence, and a recoverable ledger blocker",
        "rejects mutated supplier payment idempotency replays before release side effects",
      ]),
      evidence: [
        "Service blocks requester/approver, requester/releaser, and approver/releaser conflicts.",
        "Service blocks release while supplier bank changes are pending or destination is unapproved.",
        "Bank route checks cover ambiguous and unavailable settlement accounts separately from cash posting recovery.",
        "Release requires an approved supplier payment before writing supplier ledger, business event, audit, ledger posting status, and reconciliation queue evidence.",
      ],
      missing: ["Supplier payment release service controls or evidence tests are incomplete."],
      recommendation: "Keep supplier payment release inside AP service transaction with idempotency and reconciliation evidence.",
    }),
    makeCheck({
      id: "supplier-payment-approval.action-boundary",
      title: "Supplier payment approval has a separate action boundary",
      risk: "critical",
      files: [
        "actions/purchasing/ap-control.actions.ts",
        "actions/purchasing/__tests__/ap-control.actions.test.ts",
        "services/purchasing/ap-control.service.ts",
        "services/purchasing/payment-request-authority.ts",
        "services/purchasing/payment-request.service.ts",
      ],
      ready: freshPayment && contains(declaration(actions, "approvePayment"), [
        ...paymentScope, 'permission: "purchasing.ap.payment.approve"', "paymentRequestApprovalSchema.parse(input)",
        "await confirmPaymentRequestApproval(parsed,",
      ]) && contains(declaration(actions, "approveSupplierPaymentAction"), [
        "return approvePayment(input)",
      ]) && contains(declaration(approval, "confirmPaymentRequestApproval"), [
        'await paymentRequestAuthority(tx,scope,"approve",true)', "await readVerifiedPaymentRequest(",
        "request.payment.requestedById===scope.actorId", "await approveSupplierPaymentWithControls(",
        "requestedById:request.payment.requestedById,approvedById:scope.actorId", "actorPermissions:authority.permissions",
      ]) && service.includes('action: "supplier.payment.approve"') &&
        actionTests.includes("binds approval to a retained request and the current verified session"),
      evidence: [
        "The AP service uses the supplier payment approval policy.",
        "Approval uses fresh session claims and the requester retained on the payment.",
      ],
      missing: [
        "Payment approval action, session, retained request or service evidence is incomplete.",
        "Supplier payment approval must remain a dedicated fresh-auth boundary before release hardening can be trusted.",
      ],
      recommendation: "Verify independent payment approval through the retained request and current session.",
    }),
    makeCheck({
      id: "ap-fraud-control.policy-gate-wiring",
      title: "AP fraud-control readiness runs as a fail-mode policy gate",
      risk: "critical",
      files: ["package.json"],
      ready: includesAll(packageJson, [
        '"ap:fraud-control:gate"',
        "npm run ap:fraud-control:gate",
      ]),
      evidence: [
        "Fail-mode AP fraud-control gate is available as an npm script.",
        "The release policy path runs the AP fraud-control gate after the purchasing/AP gate.",
      ],
      missing: ["AP fraud-control checks are not wired into the fail-mode policy path."],
      recommendation: "Wire ap:fraud-control:gate into policy:gates directly after purchasing:ap:gate.",
    }),
  ]

  const summary = {
    generatedAt: new Date().toISOString(),
    mode,
    totalChecks: checks.length,
    ready: checks.filter((check) => check.status === "ready").length,
    gaps: checks.filter((check) => check.status === "gap").length,
    criticalGaps: checks.filter((check) => check.status === "gap" && check.risk === "critical").length,
  }

  return { summary, checks }
}

function renderMarkdown(report) {
  const lines = [
    "# AP Fraud Control Readiness Inventory",
    "",
    "Report mode is read-only; fail mode blocks critical gaps.",
    "",
    "## Summary",
    "",
    `- Generated at: ${report.summary.generatedAt}`,
    `- Mode: ${report.summary.mode}`,
    `- Checks: ${report.summary.totalChecks}`,
    `- Ready: ${report.summary.ready}`,
    `- Gaps: ${report.summary.gaps}`,
    `- Critical gaps: ${report.summary.criticalGaps}`,
    "",
    "## Checks",
    "",
    "| ID | Risk | Status | Evidence | Missing | Recommendation |",
    "|---|---|---|---|---|---|",
  ]

  for (const check of report.checks) {
    lines.push([
      check.id,
      check.risk,
      check.status,
      check.evidence.join("<br>"),
      check.missing.join("<br>"),
      check.recommendation || "",
    ].map((value) => String(value).replace(/\|/g, "\\|")).join(" | ").replace(/^/, "| ").replace(/$/, " |"))
  }

  return `${lines.join("\n")}\n`
}

function writeReport(root, args, report) {
  const jsonTarget = path.join(root, args.jsonOut)
  const markdownTarget = path.join(root, args.out)
  writeGeneratedReportFile(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  writeGeneratedReportFile(markdownTarget, renderMarkdown(report), "utf8")
}

if (require.main === module) {
  const args = parseArgs(process.argv)
  const root = args.root ? path.resolve(args.root) : process.cwd()
  const report = buildAPFraudControlReadiness(root, { mode: args.mode })
  writeReport(root, args, report)
  console.log(`AP fraud control readiness wrote ${report.summary.totalChecks} checks to ${args.jsonOut}`)
  if (args.mode === "fail" && report.summary.criticalGaps > 0) process.exit(1)
}

module.exports = {
  buildAPFraudControlReadiness,
  parseArgs,
  renderMarkdown,
}
