import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { expiry, lot } from "@/services/inventory/__tests__/tracked-stock-transfer.fixture"
import { assertTrackedTradeFixture, receivedAtB } from "./delivery-tracked.fixture"

const seed = process.env.RUN_TRACKED_TRADE_BROWSER_SEED === "1" ? it : it.skip
seed(
  "prepares three transferred serials at site B and independent browser logins",
  async () => {
    await assertTrackedTradeFixture()
    const manifest = path.resolve(process.env.TRACKED_TRADE_BROWSER_MANIFEST!)
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
    expect(path.basename(manifest)).toMatch(/^stoquify-tracked-trade-[a-f0-9-]+\.json$/)
    const { f, trade, received } = await receivedAtB("serial", 0.04)
    await db.location.update({
      where: { id: f.locationId, organizationId: f.organizationId },
      data: { managerId: trade.otherSiteManager.actorId },
    })
    async function credential(actorId: string) {
      const password = randomUUID() + "Aa9!"
      const hash = await hashPassword(password)
      const { email } = await db.user.update({
        where: { id: actorId, organizationId: f.organizationId },
        data: { password: hash },
        select: { email: true },
      })
      await db.account.create({
        data: { userId: actorId, accountId: actorId, providerId: "credential", password: hash },
      })
      return { email, password }
    }
    const [sales, warehouse, billing, otherSiteManager] = await Promise.all(
      [trade.sales, trade.warehouse, trade.billing, trade.otherSiteManager].map((actor) =>
        credential(actor.actorId),
      ),
    )
    const item = await db.item.findUniqueOrThrow({
      where: { id: f.itemId, organizationId: f.organizationId },
      select: { sku: true, nameEn: true },
    })
    const customer = await db.customer.findUniqueOrThrow({
      where: { id: trade.customerId, organizationId: f.organizationId },
      select: { name: true },
    })
    const sites = await db.location.findMany({
      where: { organizationId: f.organizationId, id: { in: [f.to, f.locationId] } },
      select: { id: true, name: true },
    })
    expect(await f.position(received)).toEqual({ source: [0, 0], transit: [0, 0], destination: [3, 299.99] })
    expect((await f.registry()).map((r) => [r[0], r[1], r[2]])).toEqual(
      ["S1", "S2", "S3"].map((sn) => [sn, "AVAILABLE", f.to]),
    )
    expect(
      await db.salesOrder.count({ where: { organizationId: f.organizationId, channel: "DELIVERY" } }),
    ).toBe(0)
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId: f.organizationId,
        siteId: f.to,
        siteName: sites.find((s) => s.id === f.to)!.name,
        sourceSiteId: f.locationId,
        sourceSiteName: sites.find((s) => s.id === f.locationId)!.name,
        itemId: f.itemId,
        itemSku: item.sku,
        itemName: item.nameEn,
        customerId: trade.customerId,
        customerName: customer.name,
        transferId: received.id,
        batchNumber: lot,
        expiryDate: expiry,
        serials: ["S1", "S2", "S3"],
        sales,
        warehouse,
        billing,
        otherSiteManager,
      }),
      { flag: "wx", mode: 0o600 },
    )
  },
  180_000,
)
afterAll(() => db.$disconnect())
