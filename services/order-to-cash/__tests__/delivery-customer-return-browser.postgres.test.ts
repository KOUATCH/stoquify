import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { db } from "@/prisma/db"
import { customerReturnFixture } from "./delivery-customer-return.fixture"
import { createBrowserCredentials } from "./delivery-browser-credential.fixture"
const seed = process.env.RUN_M10C_RETURN_BROWSER_SEED === "1" ? it : it.skip
seed(
  "prepares a previously invoiced serial and an independent set of browser role credentials",
  async () => {
    const target = path.resolve(process.env.M10C_RETURN_BROWSER_MANIFEST!)
    expect(path.dirname(target)).toBe(path.resolve(tmpdir()))
    expect(path.basename(target)).toMatch(/^stoquify-billed-return-[a-f0-9-]+\.json$/)
    const x = await customerReturnFixture("CANCEL", true),
      { f } = x,
      separate = x.separate!
    const [receiver, finance, sales, wrongSite] = await Promise.all([
      createBrowserCredentials(f.warehouse, []),
      createBrowserCredentials(f.billing, [
        "finance.receivables.read",
        "customers.read",
        "accounting.exports.create",
      ]),
      createBrowserCredentials(f.sales, []),
      createBrowserCredentials(f.otherSiteManager, []),
    ])
    const closed = { organizationId: f.organizationId, periodId: x.closedPeriodId }
    const certifiedPack = await db.closePackExport.findFirstOrThrow({ where: closed })
    const certifiedRun = await db.closeRun.findFirstOrThrow({ where: closed })
    expect(certifiedPack.isCertified).toBe(true)
    expect(certifiedPack.metadata).toBeNull()
    expect(certifiedRun.status).toBe("CERTIFIED")
    const { f: _actors, separate: _draft, ...origin } = x
    await writeFile(
      target,
      JSON.stringify({
        ...origin,
        organizationId: f.organizationId,
        siteId: f.locationId,
        customerId: f.customerId,
        receiver,
        finance,
        sales,
        wrongSite,
        chargedDraftId: separate.id,
        agreedTotal: separate.total.plus("3.98").toFixed(2),
        chargeLines: [
          {
            salesOrderLineId: separate.lines[0].id,
            freight: "3.34",
            freightTax: "0.64",
            taxReference: "Trial carriage tax",
          },
        ],
        expected: {
          quantity: "1.000",
          merchandiseNet: "66.66",
          merchandiseTax: "12.83",
          retainedFreight: "3.34",
          retainedFreightTax: "0.64",
          stockCost: "93.37",
          totalCredit: "79.49",
        },
      }),
      { flag: "wx", mode: 0o600 },
    )
  },
  300000,
)
afterAll(() => db.$disconnect())
