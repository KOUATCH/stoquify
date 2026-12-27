import { resolve, dirname, basename } from "node:path"
import { realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { db } from "@/prisma/db"
import { createBrowserCredentials } from "@/services/order-to-cash/__tests__/delivery-browser-credential.fixture"
import { creditFixture } from "./customer-receipt-credit.fixture"

const seed = process.env.RUN_M12_RECEIPT_CREDIT_BROWSER_SEED === "1" ? it : it.skip
seed("creates three native invoices, an older confirmed XAF100 receipt and four independent native sign-ins", async () => {
  const filename = resolve(process.env.M12_RECEIPT_CREDIT_MANIFEST!)
  expect(dirname(filename)).toBe(await realpath(tmpdir()))
  expect(basename(filename)).toMatch(/^stoquify-receipt-credit-[0-9a-f-]{36}\.json$/)
  const { f, actors, first, second, third, receipt, exactReceipt, effectiveDate, statement } = await creditFixture()
  const original = await statement()
  expect(original.closingBalance).toBe("100.00")
  expect(await db.paymentTransaction.count({ where: { organizationId: f.organizationId } })).toBe(55)
  const doc = (d: typeof first) => ({ id: d.id, number: d.documentNumber, amount: d.totalAmount.toFixed(2) })
  const bank = (b: typeof receipt) => ({ id: b.id, reference: b.reference, amount: b.amount.toFixed(2) })
  const manifest = {
    organizationId: f.organizationId, customerId: f.customerId, siteId: f.locationId, businessDate: effectiveDate,
    maker: await createBrowserCredentials(actors.maker, []), checker: await createBrowserCredentials(actors.checker, ["customers.read"]),
    independent: await createBrowserCredentials(actors.independent, []), denied: await createBrowserCredentials(actors.denied, []),
    actorIds: { maker: actors.maker.actorId, checker: actors.checker.actorId, independent: actors.independent.actorId, denied: actors.denied.actorId },
    first: doc(first), second: doc(second), third: doc(third), receipt: bank(receipt), exactReceipt: bank(exactReceipt), originalStatementId: original.statementId,
  }
  await writeFile(filename, JSON.stringify(manifest), { flag: "wx", mode: 0o600 })
}, 240_000)
afterAll(async () => { if (process.env.RUN_M12_RECEIPT_CREDIT_BROWSER_SEED === "1") await db.$disconnect() })
