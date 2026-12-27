import { expect, test, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PrismaClient } from "@prisma/client"
import { inventoryFixtureSession } from "./inventory-fixture-session"
import en from "../../messages/en.json"
import fr from "../../messages/fr.json"

type Actor = { email: string; password: string }
type Shipment = { transferId: string; allocationId: string; serial: string }
type Fixture = {
  organizationId: string; itemId: string; source: string; destination: string; periodId: string; transferId: string
  releasable: Shipment; discardable: Shipment; sound: Shipment
  receiver: Actor; manager: Actor; finance: Actor; observer: Actor
}
type Decision = "INTAKE" | "RELEASE" | "REQUEST_DISCARD" | "WRITE_OFF"
let f: Fixture, db: PrismaClient, base: string

test.skip(process.env.RUN_TRANSFER_DAMAGE_BROWSER !== "1", "Requires the isolated damaged-transfer fixture")
test.beforeAll(async () => {
  const target = new URL(process.env.DATABASE_URL!), app = new URL(process.env.TRANSFER_DAMAGE_BROWSER_BASE!)
  const name = process.env.TRANSFER_DAMAGE_TEST_DATABASE!
  expect(name).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/)
  expect([process.env.NODE_ENV, target.hostname, target.pathname, target.port, target.searchParams.get("schema") || "public"]).toEqual(
    ["test", "127.0.0.1", "/" + name, process.env.TRANSFER_DAMAGE_TEST_PORT, "public"])
  expect([app.protocol, app.hostname]).toEqual(["http:", "127.0.0.1"])
  base = app.origin
  db = new PrismaClient({ datasourceUrl: target.href })
  expect(await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`).toEqual([{name,port:Number(target.port),schema:"public"}])
  const manifest = path.resolve(process.env.TRANSFER_DAMAGE_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-damage-[a-f0-9-]+\.json$/)
  f = JSON.parse(await readFile(manifest,"utf8"))
  expect((await db.organization.findUniqueOrThrow({where:{id:f.organizationId},select:{slug:true}})).slug).toMatch(/^purchase-financial-/)
})
test.afterAll(async () => { await db?.$disconnect() })

async function open(page: Page, locale: "en" | "fr" = "en") {
  const response = await page.goto("/" + locale + "/dashboard/inventory/transfers/" + f.transferId, {waitUntil:"commit"})
  expect(response?.status(), "The signed-in transfer-detail route must be available").toBe(200)
  const copy = (locale === "fr" ? fr : en).inventoryTransferLifecycle
  await expect(page.getByRole("region", {name:copy.tracking.balances})).toBeVisible()
  return page.getByRole("region", {name:copy.damage.title})
}

async function decide(page: Page, item: Shipment, operation: Decision, reason: string, locale: "en" | "fr", options: {actor?:Actor; loseResponse?: boolean} = {}) {
  const text = (locale === "fr" ? fr : en).inventoryTransferLifecycle, copy = text.damage
  const panel = page.getByRole("region", {name:copy.title})
  const name = new RegExp("\\b" + item.serial + "\\b")
  const entry = operation === "INTAKE" ? panel.getByRole("group",{name}) : panel.getByRole("article",{name})
  const action = copy.action[operation]
  await entry.getByRole("button",{name:action, exact:true}).click()
  const form = panel.getByRole("form", {name:action, exact:true})
  await form.getByLabel(copy.reason).fill(reason)
  const commit = form.getByRole("button", {name:action, exact:true})
  let dropped = false
  if (options.loseResponse) {
    await page.route("**/dashboard/inventory/transfers/**", async route => {
      const req = route.request()
      if (dropped || req.method() !== "POST" || !req.headers()["next-action"] || !req.postData()?.includes(reason)) return route.continue()
      const response = await route.fetch({timeout:180_000})
      if (response.ok()) {
        const [row] = await db.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM stock_transfer_damage_events e
          JOIN stock_transfer_damages d ON d.id=e."caseId" AND d."organizationId"=e."organizationId"
          WHERE d."organizationId"=${f.organizationId} AND d."allocationId"=${item.allocationId} AND e.reason=${reason}`
        if (row.count === 1) { dropped = true; return route.abort("failed") }
      }
      return route.fulfill({response})
    })
  }
  await commit.click()
  if (options.actor) {
    const password = form.getByLabel(text.shortage.password)
    await expect(password.or(panel.getByText(copy.saved, {exact:true})).first()).toBeVisible()
    if (await password.isVisible()) {
      await password.fill(options.actor.password)
      await form.getByRole("button",{name:text.shortage.verify,exact:true}).click()
      await expect(password).toHaveCount(0)
      await commit.click()
    }
  }
  if (options.loseResponse) {
    await expect(form.getByRole("button",{name:copy.retry})).toBeVisible()
    expect(dropped).toBe(true)
    await page.reload({waitUntil:"commit"})
    await expect(form.getByLabel(copy.reason)).toHaveValue(reason)
    await form.getByRole("button",{name:copy.retry}).click()
  }
  await expect(form).toHaveCount(0)
  await expect(panel.getByText(copy.saved,{exact:true})).toBeVisible()
  const inspected = panel.getByRole("article",{name})
  await expect(inspected.getByText(reason,{exact:true})).toBeVisible()
}

async function destination() {
  const [level] = await db.$queryRaw<{ ready: number; held: number; heldValue: number; stockValue: number; transit: number }[]>`
    SELECT "quantityAvailable"::float8 AS ready,"quantityQuarantined"::float8 AS held,"quarantinedValue"::float8 AS "heldValue",
    "totalValue"::float8 AS "stockValue","quantityInTransit"::float8 AS transit FROM inventory_levels
    WHERE "itemId"=${f.itemId} AND "locationId"=${f.destination}`
  return level
}

test("a damaged arrival stays unavailable through independent inspection until release or a Finance write-off", async ({browser}) => {
  const contexts: import("@playwright/test").BrowserContext[] = []
  try {
    async function signedIn(actor: Actor, mobile = false) {
      const ctx = await inventoryFixtureSession(browser,base,f.organizationId,actor,mobile)
      contexts.push(ctx)
      return ctx.newPage()
    }
    const receiver = await signedIn(f.receiver), copy = en.inventoryTransferLifecycle.damage
    const panel = await open(receiver)
    await decide(receiver,f.releasable,"INTAKE","Outer carton dented. Check S2 before sale.","en",{loseResponse:true})
    await decide(receiver,f.discardable,"INTAKE","S3 arrived with a crushed casing.","en")
    expect(await destination()).toEqual({ready:0,held:2,heldValue:200,stockValue:0,transit:1})
    await expect(panel.getByRole("button",{name:copy.action.RELEASE})).toHaveCount(0)
    await expect(panel.getByRole("button",{name:copy.action.WRITE_OFF})).toHaveCount(0)
    const source = await db.inventoryLevel.findUniqueOrThrow({where:{itemId_locationId:{itemId:f.itemId,locationId:f.source}},select:{quantityAvailable:true,totalValue:true}})
    expect([source.quantityAvailable.toNumber(),source.totalValue.toNumber()]).toEqual([0,0])
    const observer = await signedIn(f.observer), view = await open(observer)
    await expect(view.getByRole("article",{name:/\bS2\b/})).toContainText(copy.status.QUARANTINED)
    await expect(view.getByRole("button")).toHaveCount(0)
    const manager = await signedIn(f.manager,true)
    await open(manager,"fr")
    await decide(manager,f.releasable,"RELEASE","S2 a passé le contrôle et peut être vendu.","fr")
    expect(await destination()).toEqual({ready:1,held:1,heldValue:100,stockValue:100,transit:1})
    await decide(manager,f.discardable,"REQUEST_DISCARD","La vérification de S3 confirme le dommage irréparable.","fr")
    await expect(manager.getByRole("button",{name:fr.inventoryTransferLifecycle.damage.action.WRITE_OFF})).toHaveCount(0)
    expect(await destination()).toEqual({ready:1,held:1,heldValue:100,stockValue:100,transit:1})
    const finance = await signedIn(f.finance), financial = await open(finance)
    await decide(finance,f.discardable,"WRITE_OFF","Inspection and original XAF 100 cost reviewed.","en",{actor:f.finance})
    expect(await destination()).toEqual({ready:1,held:0,heldValue:0,stockValue:100,transit:1})
    const states = await db.serialNumber.findMany({where:{organizationId:f.organizationId,itemId:f.itemId},select:{serialNumber:true,status:true,locationId:true},orderBy:{serialNumber:"asc"}})
    expect(states).toEqual([{serialNumber:"S1",status:"IN_TRANSIT",locationId:null},{serialNumber:"S2",status:"AVAILABLE",locationId:f.destination},{serialNumber:"S3",status:"WRITTEN_OFF",locationId:f.destination}])
    const posted = await db.$queryRaw<{status:string;journalEntryId:string|null;adjustmentId:string|null;periodId:string|null;actors:number;steps:number}[]>`
      SELECT d.status::text,d."journalEntryId",d."adjustmentId",d."periodId",count(DISTINCT e."actorId")::int AS actors,count(e.id)::int AS steps
      FROM stock_transfer_damages d JOIN stock_transfer_damage_events e ON e."caseId"=d.id AND e."organizationId"=d."organizationId"
      WHERE d."organizationId"=${f.organizationId} GROUP BY d.id ORDER BY d.status::text`
    expect(posted).toHaveLength(2)
    expect(posted[0]).toMatchObject({status:"RELEASED",actors:2,steps:2,journalEntryId:null,adjustmentId:null})
    expect(posted[1]).toMatchObject({status:"WRITTEN_OFF",actors:3,steps:3,periodId:f.periodId})
    const journal = await db.journalEntry.findUniqueOrThrow({where:{id:posted[1].journalEntryId!},include:{lines:{include:{account:true}}}})
    expect(journal).toMatchObject({status:"POSTED",currency:"XAF",sourceId:posted[1].adjustmentId,periodId:f.periodId})
    expect(journal.lines.map(l=>[l.account.mappingKey,l.debit.toNumber(),l.credit.toNumber()]).sort()).toEqual([["INVENTORY",0,100],["INVENTORY_VARIANCE",100,0]])
    await expect(financial.getByText(journal.id,{exact:false})).toBeVisible()
  } finally { await Promise.all(contexts.map(ctx=>ctx.close())) }
})
