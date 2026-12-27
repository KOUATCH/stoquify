import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { deliveryCreditFixture, deliveryDraft, type DeliveryFixture } from "./delivery-credit.fixture"
import { confirmDeliveryOrder, postDeliveryGoodsIssue } from "../delivery-order.service"

const seed = process.env.RUN_TRADE_DELIVERY_BROWSER === "1" ? it : it.skip
seed("prepares an untracked taxable item and four distinct delivery roles for Chromium", async () => {
  const url = new URL(process.env.DATABASE_URL!)
  const name = process.env.DELIVERY_CREDIT_TEST_DATABASE!
  expect(name).toMatch(/^stoquify_delivery_test_m08a_[a-f0-9]{8}$/)
  expect([process.env.NODE_ENV, url.hostname, url.pathname, url.port]).toEqual(["test", "127.0.0.1", "/" + name, process.env.DELIVERY_CREDIT_TEST_PORT])
  expect(await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`).toEqual([{ name, port:Number(url.port), schema:"public" }])
  const manifest = path.resolve(process.env.TRADE_DELIVERY_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-delivery-browser-[a-f0-9-]+\.json$/)
  async function login(organizationId: string, actorId: string) {
    const password = randomUUID() + "Aa9!"
    const hash = await hashPassword(password)
    const user = await db.user.update({ where:{ id:actorId, organizationId }, data:{ password:hash }, select:{email:true} })
    await db.account.create({ data:{ userId:actorId, accountId:actorId, providerId:"credential", password:hash } })
    return { email:user.email, password }
  }
  async function operators(f: DeliveryFixture) {
    const [sales, warehouse, billing, otherSiteManager] = await Promise.all(
      [f.sales, f.warehouse, f.billing, f.otherSiteManager].map(actor => login(f.organizationId, actor.actorId)),
    )
    return { organizationId: f.organizationId, siteId: f.locationId, itemId: f.itemId, customerId: f.customerId,
      sales, warehouse, billing, otherSiteManager }
  }
  const f = await deliveryCreditFixture()
  const rival = await deliveryDraft(f)
  const paused = await deliveryCreditFixture()
  await db.customer.update({ where: { id: paused.customerId, organizationId: paused.organizationId }, data: { creditLimit: 300 } })
  const command = (order: { id: string; version: number }) => ({
    salesOrderId: order.id, expectedVersion: order.version, commandId: randomUUID(),
  })
  const confirm = async () => (await confirmDeliveryOrder({ ...paused.sales, ...command(await deliveryDraft(paused)) })).order
  const issued = (await postDeliveryGoodsIssue({ ...paused.warehouse, ...command(await confirm()) })).order
  const reserved = await confirm()
  const draft = await deliveryDraft(paused)
  await writeFile(manifest, JSON.stringify({ ...await operators(f), competitor: rival.id,
    pause: { ...await operators(paused), issued: issued.id, reserved: reserved.id, draft: draft.id } }),
    { flag:"wx", mode:0o600 })
}, 180_000)
afterAll(()=>db.$disconnect())
