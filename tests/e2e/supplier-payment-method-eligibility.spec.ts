import { test, expect, type BrowserContext, type Page } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PrismaClient } from "@prisma/client"
import { inventoryFixtureSession } from "./inventory-fixture-session"
import requestText from "../../messages/payment-request/en.json"
import recoveryText from "../../messages/payment-posting-recovery/en.json"
import executionText from "../../messages/payment-execution/en.json"
import { paymentReconciliationCopy } from "../../components/purchasing/payment-reconciliation-copy"

type Actor = { id: string; name: string; email: string; password: string }
type Payment = { id: string; paymentNumber: string; method: string; status: string }
type Fixture = {
  cashPending: { id: string; paymentNumber: string; journalId: string }
  organizationId: string
  supplierId: string
  bankAccountId: string
  invoiceId: string
  invoiceNumber: string
  settlementAccountId: string
  providerAccountId: string
  approved: Payment
  legacy: Payment
  legacyBank: Payment
  requester: Actor
  approver: Actor
  recorder: Actor
  reconciler: Actor
  binder: Actor
}
let f: Fixture, db: PrismaClient, base: string
test.skip(
  process.env.RUN_SUPPLIER_PAYMENT_ELIGIBILITY_BROWSER !== "1",
  "Requires the named disposable Treasury fixture",
)
test.beforeAll(async () => {
  const url = new URL(process.env.DATABASE_URL!),
    name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE,
    port = Number(process.env.PAYMENT_ELIGIBILITY_TEST_PORT)
  expect(name).toMatch(/^stoquify_treasury_test_m05_[a-f0-9]+$/)
  expect([
    url.protocol,
    url.hostname,
    url.pathname,
    Number(url.port),
    url.searchParams.get("schema") ?? "public",
  ]).toEqual(["postgresql:", "127.0.0.1", "/" + name, port, "public"])
  const manifest = path.resolve(process.env.PAYMENT_ELIGIBILITY_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-payment-method-[a-f0-9-]+\.json$/)
  const app = new URL(process.env.PAYMENT_ELIGIBILITY_BROWSER_BASE!)
  expect([app.protocol, app.hostname, app.pathname]).toEqual(["http:", "127.0.0.1", "/"])
  base = app.origin
  db = new PrismaClient({ datasourceUrl: url.href })
  expect(
    await db.$queryRaw<
      Array<{ name: string; port: number }>
    >`SELECT current_database() AS name,inet_server_port() AS port`,
  ).toEqual([{ name, port }])
  f = JSON.parse(await readFile(manifest, "utf8"))
  expect(
    (await db.organization.findUniqueOrThrow({ where: { id: f.organizationId }, select: { slug: true } }))
      .slug,
  ).toMatch(/^purchase-financial-/)
})
test.afterAll(async () => {
  await db?.$disconnect()
})
const rootPath = "/en/dashboard/purchases/payables/payments/"
const amount = "21.37"
test("an independent reviewer admits a holiday-delayed bank debit and finalizes after the bank run", async ({ browser }) => {
  test.skip(process.env.SUPPLIER_BANK_CALENDAR_BROWSER !== "1", "Requires the holiday payment fixture")
  const fixture: {organizationId:string; paymentId:string; friday:string; tuesday:string; lineId:string; journalId:string; preparer:Actor; reviewer:Actor} =
    JSON.parse(await readFile(process.env.PAYMENT_ELIGIBILITY_BROWSER_MANIFEST!, "utf8"))
  expect(fixture.organizationId).toBe(f.organizationId)
  const contexts: BrowserContext[] = []
  const target = rootPath + "reconcile?payment=" + encodeURIComponent(fixture.paymentId)
  const copy = paymentReconciliationCopy("en")
  async function visit(actor: Actor) {
    const ctx = await inventoryFixtureSession(browser,base,fixture.organizationId,actor)
    contexts.push(ctx)
    const page = await ctx.newPage()
    await page.goto(target,{waitUntil:"commit", timeout:600_000})
    return page
  }
  async function verifyIdentity(page: Page, actor: Actor) {
    const dialog = page.getByRole("dialog")
    await expect(dialog).toBeVisible()
    const password = dialog.getByLabel(copy.password)
    if (await password.isVisible()) {
      await password.fill(actor.password)
      await dialog.getByRole("button",{name:copy.verify,exact:true}).click()
      await expect(password).toBeHidden()
    }
    return dialog
  }
  try {
    const planner = await visit(fixture.preparer)
    const selector = planner.getByLabel(copy.statement,{exact:true})
    await expect(selector.locator('option[value="' + fixture.lineId + '"]')).toBeAttached({ timeout: 420_000 })
    await selector.selectOption(fixture.lineId)
    await planner.getByRole("button",{name:copy.preview,exact:true}).click()
    const proposal = await verifyIdentity(planner,fixture.preparer)
    await expect(proposal.getByText(fixture.friday,{exact:true})).toBeVisible()
    await expect(proposal.getByText(fixture.tuesday,{exact:true})).toBeVisible()
    await proposal.getByRole("button",{name:copy.propose,exact:true}).click()
    await expect(planner.getByText(copy.independent,{exact:true})).toBeVisible()
    await expect(planner.getByRole("button",{name:copy.approve,exact:true})).toHaveCount(0)

    const finance = await visit(fixture.reviewer)
    await finance.getByRole("button",{name:copy.approve,exact:true}).click()
    const approval = await verifyIdentity(finance,fixture.reviewer)
    await expect(approval.getByText("TEST-ONLY-HOLIDAY · Africa/Douala",{exact:true})).toBeVisible()
    await approval.getByLabel(copy.reason).fill("Verified the original payment and the paying bank's calendar.")
    await approval.getByRole("button",{name:copy.approve,exact:true}).click()
    await expect(finance.getByRole("dialog")).toBeHidden()
    await expect(finance.getByText(copy.states.ADMITTED,{exact:true}).first()).toBeVisible()
    await expect(finance.getByRole("button",{name:copy.finalize,exact:true})).toHaveCount(0)

    // The bank operator's real reconciliation service creates the qualifying run in the isolated fixture.
    await promisify(execFile)(process.execPath,["node_modules/jest/bin/jest.js","--config","jest.workflow-repairs-postgres.config.cjs",
      "--roots","services/purchasing/__tests__","--testMatch=**/*.postgres.test.ts","--runInBand","--runTestsByPath",
      "services/purchasing/__tests__/payment-method-eligibility-browser.postgres.test.ts","--testNamePattern=runs the actual bank reconciliation"],
      {windowsHide:true,timeout:240000,env:{...process.env,SUPPLIER_BANK_CALENDAR_BROWSER:"match"}})
    await finance.reload({waitUntil:"commit"})
    await finance.getByRole("button",{name:copy.finalize,exact:true}).click()
    const final = await verifyIdentity(finance,fixture.reviewer)
    await final.getByRole("button",{name:copy.finalize,exact:true}).click()
    await expect(finance.getByText(copy.states.RECONCILED,{exact:true}).first()).toBeVisible()
    await finance.reload({waitUntil:"commit"})
    await expect(finance.getByText(copy.states.RECONCILED,{exact:true}).first()).toBeVisible()
    expect(await db.matchRecord.count({where:{organizationId:fixture.organizationId,statementLineId:fixture.lineId}})).toBe(1)
    expect(await db.journalEntry.findMany({where:{organizationId:fixture.organizationId,sourceId:fixture.paymentId},select:{id:true}})).toEqual([{id:fixture.journalId}])
  } finally { await Promise.all(contexts.map(context => context.close())) }
})
test("a returned XAF 100 credit on a closed June payment stays in Finance review", async ({ browser }) => {
  test.skip(process.env.SUPPLIER_BANK_RETURN_BROWSER !== "1", "Requires the June/July supplier-return fixture")
  const fixture: {
    organizationId: string; source: { paymentId: string; debitId: string }; paymentNumber: string; creditId: string; receiptId: string;
    debitReference: string; creditReference: string; allocations: Array<{ invoiceNumber: string; amount: string }>; preparer: Actor; finance: Actor
  } = JSON.parse(await readFile(process.env.PAYMENT_ELIGIBILITY_BROWSER_MANIFEST!, "utf8"))
  expect(fixture.organizationId).toBe(f.organizationId)
  const contexts: BrowserContext[] = []
  try {
    const treasuryContext = await inventoryFixtureSession(browser, base, fixture.organizationId, fixture.preparer)
    contexts.push(treasuryContext)
    const treasury = await treasuryContext.newPage()
    await treasury.goto(rootPath + "reconcile?payment=" + encodeURIComponent(fixture.source.paymentId), { waitUntil: "commit", timeout: 600_000 })
    const panel = treasury.getByRole("region", { name: "Returned bank payment", exact: true })
    await expect(panel).toBeVisible({ timeout: 420_000 })
    await panel.getByRole("button", { name: "Review bank return", exact: true }).click()
    const select = panel.getByLabel("Returned bank credit", { exact: true })
    await expect(select.locator('option[value="' + fixture.creditId + '"]')).toBeAttached()
    await select.selectOption(fixture.creditId)
    const send = panel.getByRole("button", { name: "Send to Finance review", exact: true })
    const password = treasury.getByLabel("Current password", { exact: true })
    if (!(await password.isVisible())) await send.click()
    const held = treasury.getByRole("region", { name: "Returned payment in Finance review", exact: true })
    await expect(held.or(password).first()).toBeVisible()
    if (await password.isVisible()) {
      await password.fill(fixture.preparer.password)
      await treasury.getByRole("button", { name: "Verify identity", exact: true }).click()
      await expect(password).toBeHidden()
      if (await send.isVisible()) await send.click()
    }
    await expect(held.getByText("Held for Finance review", { exact: true })).toBeVisible()
    await expect(held.getByText(fixture.debitReference, { exact: false }).first()).toBeVisible()
    await expect(held.getByText(fixture.creditReference, { exact: false }).first()).toBeVisible()

    const financeContext = await inventoryFixtureSession(browser, base, fixture.organizationId, fixture.finance, true)
    contexts.push(financeContext)
    const finance = await financeContext.newPage()
    const queuePath = "/en/dashboard/finance/reconciliation"
    await finance.goto(queuePath, { waitUntil: "commit", timeout: 600_000 })
    const queue = finance.getByRole("region", { name: "Returned supplier payments", exact: true })
    await expect(queue).toBeVisible({ timeout: 420_000 })
    async function openCase() {
      await queue.getByRole("button", { name: "Load returns", exact: true }).click()
      const row = queue.getByRole("button", { name: fixture.paymentNumber, exact: true })
      await expect(row).toHaveCount(1)
      await row.click()
      return finance.getByRole("region", { name: "Returned payment in Finance review", exact: true })
    }
    const stored = await openCase()
    await expect(stored.getByText("Held for Finance review", { exact: true })).toBeVisible()
    await expect(stored.getByText("Controller", { exact: true })).toBeVisible()
    await expect(stored.getByText("July 2026", { exact: true })).toBeVisible()
    await expect(stored.getByText("Period of bank credit value date", { exact: true })).toBeVisible()
    await expect(stored.getByText("Posting period", { exact: true })).toBeVisible()
    await expect(stored.getByText("Awaiting Controller decision", { exact: true })).toBeVisible()
    expect(fixture.allocations).toHaveLength(2)
    for (const allocation of fixture.allocations) {
      const invoiceRow = stored.getByRole("listitem").filter({ has: finance.getByText(allocation.invoiceNumber, { exact: true }) })
      await expect(invoiceRow).toHaveCount(1)
      await expect(invoiceRow.getByText(allocation.amount + " XAF", { exact: true })).toBeVisible()
    }
    for (const reference of [fixture.debitReference, fixture.creditReference]) {
      await expect(stored.getByText(reference, { exact: false }).first()).toBeVisible()
    }
    await stored.getByText("Source records", { exact: true }).click()
    const journal = await db.journalEntry.findFirstOrThrow({ where: { organizationId: fixture.organizationId,
      sourceId: fixture.source.paymentId, sourceType: "SUPPLIER_PAYMENT" }, select: { id: true } })
    for (const id of [fixture.source.debitId, fixture.creditId, fixture.receiptId, journal.id]) {
      await expect(stored.getByText(id, { exact: true })).toBeVisible()
    }
    await expect(stored.getByRole("button", { name: /post|approve|reissue|reopen/i })).toHaveCount(0)
    await finance.reload({ waitUntil: "commit" })
    await expect((await openCase()).getByText("Controller", { exact: true })).toBeVisible()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
  await promisify(execFile)(process.execPath, ["node_modules/jest/bin/jest.js", "--config", "jest.workflow-repairs-postgres.config.cjs",
    "--roots", "services/purchasing/__tests__", "--testMatch=**/*.postgres.test.ts", "--runInBand", "--runTestsByPath",
    "services/purchasing/__tests__/payment-method-eligibility-browser.postgres.test.ts", "--testNamePattern=verifies the retained finances"],
    { windowsHide: true, timeout: 240000, env: { ...process.env, SUPPLIER_BANK_RETURN_BROWSER: "verify" } })
})
async function open(page: Page, mode: "request" | "approve" | "record" | "reconcile" | "recovery") {
  await page.goto(rootPath + mode, { waitUntil: "commit" })
}
async function confirm(page: Page, password: string, label: string, field = "payment-password") {
  const dialog = page.getByRole("dialog")
  await expect(dialog).toBeVisible()
  const input = dialog.locator("#" + field)
  if (await input.isVisible()) await input.fill(password)
  await dialog.getByRole("button", { name: label, exact: true }).click()
}
async function form(page: Page, payment: Payment, reference: string) {
  await open(page, "record")
  const choice = page
    .locator("li")
    .filter({ has: page.getByText(payment.paymentNumber, { exact: true }) })
    .locator("button[aria-pressed]")
  await expect(choice).toBeVisible()
  if ((await choice.getAttribute("aria-pressed")) !== "true") await choice.click()
  await page.locator("#execution-executionReference").fill(reference)
  await page.locator("#execution-executedAt").fill(new Date().toISOString())
  await page.locator("#execution-evidenceUri").fill("https://example.invalid/treasury-execution")
  await page.locator("#execution-evidenceSha256").fill("c".repeat(64))
  await page.getByRole("button", { name: executionText.review, exact: true }).click()
}
async function persisted(id: string) {
  const [payment, allocations, journals, transactions, events] = await Promise.all([
    db.supplierPayment.findFirstOrThrow({ where: { id, organizationId: f.organizationId } }),
    db.supplierPaymentAllocation.count({
      where: { supplierPaymentId: id, organizationId: f.organizationId },
    }),
    db.journalEntry.count({
      where: {
        organizationId: f.organizationId,
        sourceType: "SUPPLIER_PAYMENT",
        sourceId: id,
        status: "POSTED",
      },
    }),
    db.paymentTransaction.count({
      where: { organizationId: f.organizationId, sourceType: "SUPPLIER_PAYMENT", sourceId: id },
    }),
    db.businessEvent.count({
      where: {
        organizationId: f.organizationId,
        sourceType: "SUPPLIER_PAYMENT",
        sourceId: id,
        eventType: "supplier.payment.execution_recorded",
        status: "APPLIED",
      },
    }),
  ])
  return {
    status: payment.status,
    allocations,
    journals,
    transactions,
    events,
    recordedBy: payment.releasedById,
  }
}

test("a requester, approver, execution recorder and reconciler follow the admissible evidence path", async ({
  browser,
}) => {
  const contexts: BrowserContext[] = []
  async function login(actor: Actor) {
    const c = await inventoryFixtureSession(browser, base, f.organizationId, {
      email: actor.email,
      password: actor.password,
    })
    contexts.push(c)
    return c.newPage()
  }
  try {
    const request = await login(f.requester)
    await open(request, "request")
    const method = request.locator("#payment-method")
    for (const id of ["CASH", "BANK_TRANSFER"])
      await expect(method.locator('option[value="' + id + '"]')).toBeEnabled()
    for (const id of ["CREDIT", "STORE_CREDIT", "CARD", "CHEQUE", "MOBILE_MONEY", "MIXED"])
      await expect(method.locator('option[value="' + id + '"]')).toBeDisabled()
    await request.getByText(requestText.eligibility.eligibilityTitle, { exact: true }).click()
    await expect(
      request.getByText(requestText.eligibility.reason.UNSUPPORTED_METHOD, { exact: false }).first(),
    ).toBeVisible()
    console.info("Treasury browser verified eight method choices")
    await expect(request.locator("#payment-supplier option").filter({ hasText: /./ }).first()).toBeAttached()
    await request.locator("#payment-supplier").selectOption(f.supplierId)
    await expect(request.locator('#payment-bank option[value="' + f.bankAccountId + '"]')).toBeAttached()
    await request.locator("#payment-bank").selectOption(f.bankAccountId)
    console.info("Treasury browser selected the approved supplier destination")
    await method.selectOption("CASH")
    await expect(request.getByText(requestText.eligibility.proof.CASH_VOUCHER, { exact: true })).toBeVisible()
    await method.selectOption("BANK_TRANSFER")
    await expect(
      request.getByText(requestText.eligibility.proof.BANK_STATEMENT, { exact: true }),
    ).toBeVisible()
    await request.getByRole("checkbox", { name: new RegExp(f.invoiceNumber) }).check()
    await request.locator('[id="amount-' + f.invoiceId + '"]').fill(amount)
    console.info("Treasury browser allocated the invoice")
    await request.locator("#payment-date").fill(new Date().toISOString().slice(0, 10))
    const note = "M05 browser " + randomUUID()
    await request.locator("#payment-document").fill("https://example.invalid/treasury-request")
    await request.locator("#payment-hash").fill("b".repeat(64))
    await request.locator("#payment-notes").fill(note)
    await request.getByRole("button", { name: requestText.review, exact: true }).click()
    await confirm(request, f.requester.password, requestText.confirmRequest)
    await expect(request.getByRole("dialog").getByRole("status")).toBeVisible()
    const created = await db.supplierPayment.findFirstOrThrow({
      where: { organizationId: f.organizationId, supplierId: f.supplierId, notes: note },
    })
    expect(created.status).toBe("DRAFT")
    expect(created.requestedById).toBe(f.requester.id)
    console.info("Treasury browser submitted the request")
    const approver = await login(f.approver)
    await open(approver, "approve")
    await approver
      .locator("li")
      .filter({ has: approver.getByText(created.paymentNumber, { exact: true }) })
      .getByRole("button", { name: requestText.reviewRequest, exact: true })
      .click()
    await confirm(approver, f.approver.password, requestText.confirmApproval)
    await expect(approver.getByRole("dialog").getByRole("status")).toBeVisible()
    const approved = await db.supplierPayment.findFirstOrThrow({
      where: { id: created.id, organizationId: f.organizationId },
    })
    expect(approved.status).toBe("APPROVED")
    expect(approved.approvedById).toBe(f.approver.id)

    console.info("Treasury browser independently approved the request")
    const recorder = await login(f.recorder)
    await form(recorder, f.approved, "M05-revoked-" + randomUUID())
    await expect(recorder.getByRole("dialog")).toBeVisible()
    const before = await persisted(f.approved.id)
    const balanceBefore = await db.supplierInvoice.findFirstOrThrow({
      where: { organizationId: f.organizationId, id: f.invoiceId },
      select: { amountPaid: true },
    })
    try {
      expect(
        (
          await db.settlementAccount.updateMany({
            where: {
              id: f.settlementAccountId,
              organizationId: f.organizationId,
              providerAccountId: f.providerAccountId,
              approvalStatus: "APPROVED",
            },
            data: { approvalStatus: "RETIRED" },
          })
        ).count,
      ).toBe(1)
      await confirm(recorder, f.recorder.password, executionText.confirm, "execution-password")
      await expect(
        recorder
          .getByRole("alert")
          .filter({ hasText: requestText.eligibility.reason.BANK_SETTLEMENT_UNAVAILABLE }),
      ).toBeVisible()
      expect(await persisted(f.approved.id)).toEqual(before)
      expect(
        (
          await db.supplierInvoice.findFirstOrThrow({
            where: { organizationId: f.organizationId, id: f.invoiceId },
          })
        ).amountPaid.toString(),
      ).toBe(balanceBefore.amountPaid.toString())
    } finally {
      expect(
        (
          await db.settlementAccount.updateMany({
            where: {
              id: f.settlementAccountId,
              organizationId: f.organizationId,
              providerAccountId: f.providerAccountId,
              approvalStatus: "RETIRED",
            },
            data: { approvalStatus: "APPROVED" },
          })
        ).count,
      ).toBe(1)
    }
    console.info("Treasury browser verified the revoked route")
    const reference = "M05-retry-" + randomUUID()
    await form(recorder, approved, reference)
    await expect(recorder.getByRole("dialog")).toBeVisible()
    let dropped = false
    await recorder.route("**/*", async (route) => {
      const req = route.request()
      if (
        !dropped &&
        req.method() === "POST" &&
        req.headers()["next-action"] &&
        req.postData()?.includes(reference)
      ) {
        const response = await route.fetch({ timeout: 180000 })
        if ((await persisted(approved.id)).events === 1) {
          dropped = true
          await route.abort("failed")
          return
        }
        await route.fulfill({ response })
        return
      }
      await route.fallback()
    })
    await confirm(recorder, f.recorder.password, executionText.confirm, "execution-password")
    await expect.poll(() => dropped, { timeout: 180000 }).toBe(true)
    await recorder.reload({ waitUntil: "commit" })
    await confirm(recorder, f.recorder.password, executionText.retry, "execution-password")
    await expect(recorder.getByRole("dialog").getByRole("status")).toBeVisible()
    expect(await persisted(approved.id)).toMatchObject({
      allocations: 1,
      journals: 1,
      transactions: 1,
      events: 1,
      recordedBy: f.recorder.id,
    })
    const paid = await db.supplierInvoice.findFirstOrThrow({
      where: { organizationId: f.organizationId, id: f.invoiceId },
    })
    expect(paid.amountPaid.minus(balanceBefore.amountPaid).toFixed(2)).toBe(amount)

    console.info("Treasury browser replayed a lost recording confirmation")
    const reconciler = await login(f.reconciler)
    await open(reconciler, "reconcile")
    const legacy = reconciler
      .getByRole("region", { name: requestText.eligibility.exceptionQueue })
      .locator("li")
      .filter({ hasText: f.legacy.paymentNumber })
    await expect(legacy).toBeVisible()
    await expect(legacy).toContainText(f.reconciler.name)
    await expect(legacy).toContainText(requestText.eligibility.reason.UNSUPPORTED_METHOD)
    await expect(legacy).toContainText(requestText.methods.CHEQUE)
    await legacy.locator("summary").click()
    await expect(legacy).toContainText(f.recorder.id)
    await expect(legacy.getByRole("button")).toHaveCount(0)
    expect(
      (
        await db.supplierPayment.findFirstOrThrow({
          where: { organizationId: f.organizationId, id: f.legacy.id },
        })
      ).method,
    ).toBe("CHEQUE")
  } finally {
    await Promise.all(contexts.map((c) => c.close()))
  }
})

test("an independent reviewer binds a legacy bank approval on its original payment", async ({ browser }) => {
  const ctx: BrowserContext[] = []
  async function login(actor: Actor) {
    const c = await inventoryFixtureSession(browser, base, f.organizationId, {
      email: actor.email,
      password: actor.password,
    })
    ctx.push(c)
    return c.newPage()
  }
  try {
    const recorder = await login(f.recorder),
      original = await db.supplierPayment.findFirstOrThrow({
        where: { organizationId: f.organizationId, id: f.legacyBank.id },
      })
    await form(recorder, f.legacyBank, "M05-legacy-held-" + randomUUID())
    await expect(
      recorder
        .getByRole("alert")
        .filter({ hasText: requestText.eligibility.reason.BANK_ROUTE_APPROVAL_REQUIRED }),
    ).toBeVisible()
    expect(await persisted(original.id)).toMatchObject({
      status: "APPROVED",
      journals: 0,
      transactions: 0,
      events: 0,
    })
    const binder = await login(f.binder)
    await open(binder, "approve")
    const candidate = binder
      .locator("li")
      .filter({ has: binder.getByText(original.paymentNumber, { exact: true }) })
    await candidate.getByRole("button", { name: requestText.eligibility.binding.title, exact: true }).click()
    const dialog = binder.getByRole("dialog")
    await expect(dialog).toContainText(requestText.eligibility.binding.account)
    await confirm(binder, f.binder.password, requestText.eligibility.binding.confirm)
    await expect(dialog.getByRole("status")).toBeVisible()
    const retained = await db.supplierPayment.findFirstOrThrow({
      where: { id: original.id, organizationId: f.organizationId },
    })
    expect([
      retained.status,
      retained.requestedById,
      retained.approvedById,
      retained.approvedAt,
      retained.metadata,
    ]).toEqual([
      original.status,
      original.requestedById,
      original.approvedById,
      original.approvedAt,
      original.metadata,
    ])
    expect(
      await db.businessEvent.count({
        where: {
          organizationId: f.organizationId,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: original.id,
          eventType: "supplier.payment.bank_route_bound",
          status: "APPLIED",
          actorId: f.binder.id,
        },
      }),
    ).toBe(1)
    await dialog.getByRole("button", { name: requestText.close, exact: true }).last().click()
    await binder.getByRole("checkbox", { name: requestText.allStates }).check()
    await binder.getByRole("button", { name: requestText.refreshRequests, exact: true }).click()
    await candidate.getByRole("button", { name: requestText.history, exact: true }).click()
    const history = binder.getByRole("region", { name: requestText.history })
    await expect(history).toContainText(requestText.eligibility.binding.record)
    await expect(history).toContainText(f.binder.name)
    await form(binder, f.legacyBank, "M05-self-record-" + randomUUID())
    await expect(binder.getByRole("alert").filter({ hasText: executionText.independent })).toBeVisible()
    await form(recorder, f.legacyBank, "M05-bound-" + randomUUID())
    await confirm(recorder, f.recorder.password, executionText.confirm, "execution-password")
    await expect(recorder.getByRole("dialog").getByRole("status")).toBeVisible()
    expect(await persisted(original.id)).toMatchObject({
      allocations: 1,
      journals: 1,
      transactions: 1,
      events: 1,
      recordedBy: f.recorder.id,
    })
  } finally {
    await Promise.all(ctx.map((c) => c.close()))
  }
})

test("cash with a missing ledger stays in posting recovery until its original journal is posted", async ({
  browser,
}) => {
  const operator = await inventoryFixtureSession(browser, base, f.organizationId, {
    email: f.binder.email,
    password: f.binder.password,
  })
  const treasury = await inventoryFixtureSession(browser, base, f.organizationId, {
    email: f.reconciler.email,
    password: f.reconciler.password,
  })
  try {
    const p = await operator.newPage(),
      r = await treasury.newPage(),
      cash = f.cashPending
    const where = { organizationId: f.organizationId, id: cash.journalId, type: "CASH" as const }
    await open(r, "reconcile")
    await expect(r.getByRole("heading", { name: new RegExp(f.legacy.paymentNumber) })).toBeVisible()
    await expect(r.locator("li").filter({ hasText: cash.paymentNumber }).getByRole("button")).toHaveCount(0)
    await open(p, "recovery")
    const row = p.locator("li").filter({ has: p.getByText(cash.paymentNumber, { exact: true }) })
    await expect(row).toContainText(recoveryText.states.FAILED)
    await row.getByRole("button", { name: recoveryText.review, exact: true }).click()
    const dialog = p.getByRole("dialog")
    await expect(dialog).toContainText(recoveryText.blockers.JOURNAL_UNAVAILABLE)
    await expect(dialog.getByRole("button", { name: recoveryText.confirm, exact: true })).toHaveCount(0)
    await dialog.getByRole("button", { name: recoveryText.close, exact: true }).last().click()
    const before = await persisted(cash.id)
    expect(before).toMatchObject({ allocations: 1, journals: 0, transactions: 1, events: 1 })
    expect(
      (await db.journal.updateMany({ where: { ...where, isActive: false }, data: { isActive: true } })).count,
    ).toBe(1)
    await row.getByRole("button", { name: recoveryText.review, exact: true }).click()
    await expect(dialog).toContainText(recoveryText.ready)
    await confirm(p, f.binder.password, recoveryText.confirm, "recovery-password")
    await expect(dialog.getByRole("status")).toBeVisible()
    await expect(dialog.getByRole("status")).toContainText(recoveryText.cashVoucher)
    expect(await persisted(cash.id)).toEqual({ ...before, journals: 1 })
    await r.reload({ waitUntil: "commit" })
    await expect(r.locator("li").filter({ hasText: cash.paymentNumber }).getByRole("button")).toBeVisible()
    expect(
      (
        await db.paymentException.findFirstOrThrow({
          where: { organizationId: f.organizationId, sourceId: cash.id, status: "OPEN" },
        })
      ).type,
    ).toBe("MANUAL_REVIEW_REQUIRED")
    expect(await db.matchRecord.count({ where: { organizationId: f.organizationId } })).toBe(0)
  } finally {
    await operator.close()
    await treasury.close()
  }
})
