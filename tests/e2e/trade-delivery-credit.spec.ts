import { expect, test, type Page } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { inventoryFixtureSession } from "./inventory-fixture-session"

type Login = { email:string; password:string }
type Operators = { organizationId:string; siteId:string; itemId:string; customerId:string;
  sales:Login; warehouse:Login; billing:Login; otherSiteManager:Login }
type Fixture = Operators & { competitor: string; pause: Operators & { issued: string; reserved: string; draft: string } }
const phase = process.env.TRADE_DELIVERY_BROWSER_PHASE ?? "open"
const stockBalance = { quantityOnHand: true, quantityReserved: true, quantityAvailable: true, totalValue: true } as const
test.skip(process.env.RUN_TRADE_DELIVERY_BROWSER!=="1","Requires the local disposable trade delivery fixture.")
let base:string, f:Fixture, db:PrismaClient
test.beforeAll(async()=>{
  const url=new URL(process.env.DATABASE_URL!)
  const name=process.env.DELIVERY_CREDIT_TEST_DATABASE!
  expect(name).toMatch(/^stoquify_delivery_test_m08a_[a-f0-9]{8}$/)
  expect([process.env.NODE_ENV,url.hostname,url.pathname,url.port]).toEqual(["test","127.0.0.1","/"+name,process.env.DELIVERY_CREDIT_TEST_PORT])
  db=new PrismaClient({ datasourceUrl:url.href })
  expect(await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`).toEqual([{name,port:Number(url.port),schema:"public"}])
  const app=new URL(process.env.TRADE_DELIVERY_BROWSER_BASE!)
  expect([app.protocol,app.hostname]).toEqual(["http:","127.0.0.1"])
  base=app.origin
  const manifest=path.resolve(process.env.TRADE_DELIVERY_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-delivery-browser-[a-f0-9-]+\.json$/)
  f=JSON.parse(await readFile(manifest,"utf8"))
})
test.afterAll(()=>db?.$disconnect())

async function invoice(page: Page, password: string) {
  await page.getByRole("button", { name: "Post invoice", exact: true }).click()
  const completed = page.getByText("Posted to receivables", { exact: true })
  const assurance = page.getByLabel("Password", { exact: true })
  await expect(completed.or(assurance).first()).toBeVisible()
  if (await assurance.isVisible()) {
    await assurance.fill(password)
    await page.getByRole("button", { name: "Verify my identity" }).click()
    await page.getByRole("button", { name: "Retry the same command" }).click()
  }
  await expect(completed).toBeVisible()
}

test("credit, stock issue and invoice tie out from the sales, warehouse and billing screens",async({browser})=>{
  test.skip(phase !== "open", "Run on the open fixture before the release pause.")
  const sessions: Awaited<ReturnType<typeof inventoryFixtureSession>>[] = []
  try {
    for (const [index, actor] of [f.sales, f.warehouse, f.billing, f.otherSiteManager].entries()) {
      sessions.push(await inventoryFixtureSession(browser, base, f.organizationId, actor, index === 3))
    }
    const [sales,warehouse,billing,other]=await Promise.all(sessions.map(s=>s.newPage()))
    const list="/en/dashboard/sales/deliveries?site="+f.siteId
    await sales.goto(list,{waitUntil:"commit"})
    await sales.getByRole("combobox",{name:"Customer",exact:true}).selectOption(f.customerId)
    await sales.getByRole("combobox",{name:"Item to deliver",exact:true}).selectOption(f.itemId)
    await sales.getByRole("button",{name:"Add item",exact:true}).click()
    await sales.getByRole("button",{name:"Create trade order"}).click()
    const heading=sales.getByRole("heading",{name:/^DO-/})
    await expect(heading).toBeVisible()
    const number=await heading.innerText()
    const orderId=(await db.salesOrder.findFirstOrThrow({ where:{ organizationId:f.organizationId,orderNumber:number },select:{id:true} })).id
    const orderUrl=list+"&order="+orderId
    await expect(sales.getByText("72.00 XAF",{exact:true})).toBeVisible()
    await sales.getByRole("button",{name:"Check credit and reserve stock"}).click()
    await expect(sales.getByText("Credit reserved",{exact:true})).toBeVisible()
    await sales.goto(list+"&order="+f.competitor,{waitUntil:"commit"})
    await sales.getByRole("button",{name:"Check credit and reserve stock"}).click()
    await expect(sales.getByText("Credit hold",{exact:true})).toBeVisible()
    await sales.reload({waitUntil:"commit"})
    await expect(sales.getByText("Credit limit reached", { exact: true })).toBeVisible()
    expect(await db.deliveryGoodsIssue.count({where:{salesOrderId:f.competitor}})).toBe(0)
    await other.goto(orderUrl,{waitUntil:"commit"})
    await expect(other.getByRole("heading",{name:"Dashboard page not found"})).toBeVisible()
    await expect(other.getByRole("heading",{name:number})).toHaveCount(0)
    await expect(other.getByRole("button",{name:"Post goods issue"})).toHaveCount(0)
    await warehouse.goto(orderUrl,{waitUntil:"commit"})
    await expect(warehouse.getByRole("heading",{name:number})).toBeVisible()
    let dropped=false
    await warehouse.route("**/dashboard/sales/deliveries**",async route=>{
      if(dropped || route.request().method()!=="POST" || !route.request().headers()["next-action"]) return route.continue()
      const response=await route.fetch({timeout:180000})
      if(await db.deliveryGoodsIssue.count({where:{organizationId:f.organizationId,salesOrderId:orderId}})===1){
        dropped=true;await route.abort("failed");return
      }
      await route.fulfill({response})
    })
    await warehouse.getByRole("button",{name:"Post goods issue"}).click()
    await expect(warehouse.getByRole("button",{name:"Retry the same command"})).toBeVisible()
    await warehouse.getByRole("button",{name:"Retry the same command"}).click()
    await expect(warehouse.getByText("Issued and unbilled",{exact:true})).toBeVisible()
    expect(dropped).toBe(true)
    await billing.goto(orderUrl,{waitUntil:"commit"})
    await invoice(billing, f.billing.password)
    const journals=await db.journalEntry.findMany({where:{organizationId:f.organizationId,sourceType:{in:["DELIVERY_GOODS_ISSUE","DELIVERY_INVOICE"]}},
      include:{lines:{include:{account:true}}}})
    expect(journals).toHaveLength(2)
    expect(journals.flatMap(j=>j.lines.map(l=>[l.account.mappingKey,l.debit.toNumber(),l.credit.toNumber()])).sort()).toEqual([
      ["ACCOUNTS_RECEIVABLE",72,0],["COGS",100,0],["INVENTORY",0,100],["OUTPUT_VAT",0,12],["SALES_REVENUE",0,60],
    ])
    const stock=await db.inventoryLevel.findUniqueOrThrow({where:{itemId_locationId:{itemId:f.itemId,locationId:f.siteId}}, select: stockBalance})
    expect([stock.quantityOnHand,stock.quantityReserved,stock.quantityAvailable,stock.totalValue].map(v=>v.toNumber())).toEqual([4,0,4,400])
    expect(await db.customerReceivableDocument.count({where:{organizationId:f.organizationId,sourceSalesOrderId:orderId}})).toBe(1)
  } finally { await Promise.all(sessions.map(s=>s.close())) }
})

test("the paused workbench blocks new commitments while Sales cancels and Finance bills prior issues", async ({ browser }) => {
  test.skip(phase !== "paused", "Run with new releases paused on the isolated app.")
  const fxt = f.pause
  const baseRoute = "/en/dashboard/sales/deliveries?site=" + fxt.siteId
  const sessions: Awaited<ReturnType<typeof inventoryFixtureSession>>[] = []
  try {
    for (const actor of [fxt.sales, fxt.warehouse, fxt.billing]) sessions.push(await inventoryFixtureSession(browser, base, fxt.organizationId, actor))
    const [sales, warehouse, billing] = await Promise.all(sessions.map(session => session.newPage()))
    await sales.goto(baseRoute, { waitUntil: "commit" })
    const paused = "New orders, reservations and goods issues are paused. Issued orders can still be invoiced."
    await expect(sales.getByText(paused, { exact: true })).toBeVisible()
    await expect(sales.getByRole("button", { name: "Create trade order" })).toHaveCount(0)
    await sales.goto(baseRoute + "&order=" + fxt.draft, { waitUntil: "commit" })
    await expect(sales.getByText(paused, { exact: true })).toBeVisible()
    await expect(sales.getByRole("button", { name: "Check credit and reserve stock" })).toHaveCount(0)
    await warehouse.goto(baseRoute + "&order=" + fxt.reserved, { waitUntil: "commit" })
    await expect(warehouse.getByText(paused, { exact: true })).toBeVisible()
    await expect(warehouse.getByRole("button", { name: "Post goods issue" })).toHaveCount(0)
    await sales.goto(baseRoute + "&order=" + fxt.reserved, { waitUntil: "commit" })
    await sales.getByText("Cancel order", { exact: true }).click()
    await sales.getByLabel("Cancellation reason").fill("Customer cancelled before warehouse dispatch")
    await sales.getByRole("button", { name: "Confirm cancellation" }).click()
    await expect(sales.getByText("Released", { exact: true }).first()).toBeVisible()
    await billing.goto(baseRoute + "&order=" + fxt.issued, { waitUntil: "commit" })
    await invoice(billing, fxt.billing.password)
    expect(await db.deliveryGoodsIssue.count({ where: { organizationId: fxt.organizationId } })).toBe(1)
    expect(await db.customerReceivableDocument.count({ where: { organizationId: fxt.organizationId, sourceSalesOrderId: fxt.issued } })).toBe(1)
    const stock = await db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: fxt.itemId, locationId: fxt.siteId } }, select: stockBalance })
    expect([stock.quantityOnHand, stock.quantityReserved, stock.quantityAvailable, stock.totalValue].map(v => v.toNumber())).toEqual([4, 0, 4, 400])
  } finally { await Promise.all(sessions.map(session => session.close())) }
})

test("after resumption Sales and Warehouse can reserve and issue the draft held during the pause", async ({ browser }) => {
  test.skip(phase !== "resumed", "Run after the same isolated deployment resumes new releases.")
  const fxt = f.pause
  const orderUrl = "/en/dashboard/sales/deliveries?site=" + fxt.siteId + "&order=" + fxt.draft
  const sessions: Awaited<ReturnType<typeof inventoryFixtureSession>>[] = []
  try {
    for (const actor of [fxt.sales, fxt.warehouse]) sessions.push(await inventoryFixtureSession(browser, base, fxt.organizationId, actor))
    const [page, warehouse] = await Promise.all(sessions.map(session => session.newPage()))
    await page.goto(orderUrl, { waitUntil: "commit" })
    await page.getByRole("button", { name: "Check credit and reserve stock" }).click()
    await expect(page.getByText("Credit reserved", { exact: true })).toBeVisible()
    const inventory = () => db.inventoryLevel.findUniqueOrThrow({ where: { itemId_locationId: { itemId: fxt.itemId, locationId: fxt.siteId } }, select: stockBalance })
    const reserved = await inventory()
    expect([reserved.quantityOnHand, reserved.quantityReserved, reserved.quantityAvailable, reserved.totalValue].map(v => v.toNumber())).toEqual([4, 1, 3, 400])
    await warehouse.goto(orderUrl, { waitUntil: "commit" })
    await warehouse.getByRole("button", { name: "Post goods issue" }).click()
    await expect(warehouse.getByText("Issued and unbilled", { exact: true })).toBeVisible()
    const issued = await inventory()
    expect([issued.quantityOnHand, issued.quantityReserved, issued.quantityAvailable, issued.totalValue].map(v => v.toNumber())).toEqual([3, 0, 3, 300])
    expect(await db.deliveryGoodsIssue.count({ where: { organizationId: fxt.organizationId, salesOrderId: fxt.draft } })).toBe(1)
    expect(await db.customerReceivableDocument.count({ where: { organizationId: fxt.organizationId, sourceSalesOrderId: fxt.draft } })).toBe(0)
  } finally { await Promise.all(sessions.map(session => session.close())) }
})
