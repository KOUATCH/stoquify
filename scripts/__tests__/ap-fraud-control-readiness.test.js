const fs = require("fs")
const os = require("os")
const path = require("path")

const {
  buildAPFraudControlReadiness,
  parseArgs,
  renderMarkdown,
} = require("../ap-fraud-control-readiness")

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ap-fraud-control-readiness-"))
}

function writeFile(root, relativePath, content) {
  const target = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, "utf8")
}

function writeCompleteFixture(root) {
  const report = buildAPFraudControlReadiness(process.cwd())
  const files = new Set(report.checks.flatMap(check => check.files))
  for (const file of files) {
    writeFile(root, file, fs.readFileSync(path.join(process.cwd(), file), "utf8"))
  }
}
describe("ap fraud control readiness", () => {
  it("reports the current repo supplier payment approval boundary as ready in report mode", () => {
    const report = buildAPFraudControlReadiness(process.cwd(), { mode: "report" })
    const approval = report.checks.find((check) => check.id === "supplier-payment-approval.action-boundary")

    expect(report.summary.totalChecks).toBe(9)
    expect(report.summary.gaps).toBe(0)
    expect(report.summary.criticalGaps).toBe(0)
    expect(approval).toMatchObject({
      risk: "critical",
      status: "ready",
    })
    expect(approval.missing).toHaveLength(0)
    expect(renderMarkdown(report)).toContain("supplier-payment-approval.action-boundary")
  })

  it("marks all checks ready when the approval boundary exists", () => {
    const root = makeTempRepo()
    writeCompleteFixture(root)

    const report = buildAPFraudControlReadiness(root, { mode: "report" })

    expect(report.summary.gaps).toBe(0)
    expect(report.checks.every((check) => check.status === "ready")).toBe(true)
  })

  it("marks policy gate wiring as a critical gap when missing", () => {
    const root = makeTempRepo()
    writeCompleteFixture(root)
    writeFile(root, "package.json", JSON.stringify({ scripts: {} }))

    const report = buildAPFraudControlReadiness(root, { mode: "fail" })
    const wiring = report.checks.find((check) => check.id === "ap-fraud-control.policy-gate-wiring")

    expect(report.summary.gaps).toBe(1)
    expect(report.summary.criticalGaps).toBe(1)
    expect(wiring).toMatchObject({ risk: "critical", status: "gap" })
  })

  const actions = "actions/purchasing/ap-control.actions.ts"
  const service = "services/purchasing/"
  it.each([
    [actions, "claims.tenantId !== ctx.orgId", "supplier-bank-request.action-boundary"],
    [actions, "submitSupplierBankChange(parsed, bankScope(ctx, claims))", "supplier-bank-request.action-boundary"],
    [actions, 'supplierBankDecision("approve")', "supplier-bank-approval.action-boundary"],
    [service + "supplier-bank-workbench.service.ts", "await authority(tx, scope, decision)", "supplier-bank-approval.action-boundary"],
    [actions, "confirmPaymentRequestApproval(parsed,", "supplier-payment-approval.action-boundary"],
    [service + "payment-request.service.ts", "requestedById:request.payment.requestedById,approvedById:scope.actorId", "supplier-payment-approval.action-boundary"],
    [service + "payment-request-authority.ts", "if (commit && !fresh) throw", "supplier-payment-release.action-boundary"],
    [service + "payment-release.service.ts", "preview.revision!==command.expectedRevision", "supplier-payment-release.action-boundary"],
    [service + "payment-release.service.ts", "await approvedBankRouteInTx(tx,request,scope.actorId)", "supplier-payment-release.service-control"],
    [service + "ap-control.service.ts", "accountId:settlementRoute.ledgerAccountId", "supplier-payment-release.service-control"],
    [service + "__tests__/payment-method-eligibility.postgres.test.ts", "BANK_SETTLEMENT_AMBIGUOUS", "supplier-payment-release.service-control"],
    [service + "payment-request-authority.ts", "if (!access.allowed) throw", "supplier-payment-approval.action-boundary"],
    [service + "__tests__/supplier-bank-workbench.postgres.test.ts", "blocks pending payment operations", "supplier-payment-release.service-control"],
  ])("flags %s without %s", (file, marker, id) => {
    const root = makeTempRepo()
    try {
      writeCompleteFixture(root)
      const source = fs.readFileSync(path.join(root, file), "utf8")
      expect(source).toContain(marker)
      writeFile(root, file, source.replaceAll(marker, "removed"))
      const report = buildAPFraudControlReadiness(root, { mode: "fail" })
      expect(report.checks.find(check => check.id === id).status).toBe("gap")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([
    ["function supplierBankDecision(", "supplier-bank-approval.action-boundary"],
    ["const approvePayment = protect", "supplier-payment-approval.action-boundary"],
    ["const releasePayment = protect", "supplier-payment-release.action-boundary"],
  ])("does not borrow fresh auth from another action for %s", (start, id) => {
    const root = makeTempRepo()
    try {
      writeCompleteFixture(root)
      const source = fs.readFileSync(path.join(root, actions), "utf8")
      const index = source.indexOf(start)
      expect(index).toBeGreaterThan(0)
      writeFile(root, actions, source.slice(0, index) + source.slice(index).replace("freshAuth: true", "freshAuth: false"))
      const report = buildAPFraudControlReadiness(root, { mode: "fail" })
      expect(report.checks.find(check => check.id === id).status).toBe("gap")
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it("parses report output arguments", () => {
    expect(parseArgs(["node", "script", "--mode", "report", "--out", "x.md", "--json-out", "x.json"])).toEqual({
      mode: "report",
      out: "x.md",
      jsonOut: "x.json",
    })
  })
})
