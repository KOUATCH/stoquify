import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { CUSTOMER_RECEIVABLE_REFERENCE_TYPE } from "@/services/accounting/customer-receivable-document.service"
import { openItemsScopeSchema, type OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"
import { getOpenItemsDashboard } from "@/services/finance/open-items-dashboard.service"
import { arPortfolioPageSql, arPortfolioTotalsSql } from "@/services/finance/ar-portfolio-aging.sql"
import { getSalesReceivables } from "@/services/analytics/sales-collections.service"
import { getCustomerAROpenItems } from "@/services/accounting/ar-open-item.service"
import { readARSalesPositionInTx } from "@/services/finance/ar-portfolio-aging.service"
import { arPortfolioFixture } from "./ar-portfolio-aging.fixture"

const suite = process.env.RUN_AR_PORTFOLIO_POSTGRES === "1" ? describe : describe.skip
suite("complete customer portfolio aging on PostgreSQL", () => {
  jest.setTimeout(120_000)
  let f: Awaited<ReturnType<typeof arPortfolioFixture>>
  const previousPilot = process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS, previousEnabled = process.env.AR_PORTFOLIO_AGING_ENABLED
  beforeAll(async () => {
    const name = process.env.AR_PORTFOLIO_TEST_DATABASE ?? process.env.TRANSFER_CUSTODY_TEST_DATABASE!, url = new URL(process.env.DATABASE_URL!)
    expect(process.env.NODE_ENV).toBe("test")
    expect(name).toMatch(/^(stoquify_ar_portfolio_test_[a-f0-9]{8}|stoquify_transfer_test_m02c_c9812e50)$/)
    expect([url.hostname,url.pathname,url.port,url.searchParams.get("schema") ?? "public"]).toEqual(["127.0.0.1","/"+name,process.env.AR_PORTFOLIO_TEST_PORT ?? process.env.TRANSFER_CUSTODY_TEST_PORT,"public"])
    expect(await db.$queryRaw`SELECT current_database() AS db, inet_server_port() AS port, current_schema() AS schema`)
      .toEqual([{db:name,port:Number(url.port),schema:"public"}])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
    if (process.env.M11_PLAN_STAGE === "after-index" && name.startsWith("stoquify_ar_portfolio_test_")) {
      const prior=JSON.parse(await readFile(path.resolve(process.cwd(),".codex-tmp/m11-ar-aging/portfolio-before-index.json"),"utf8"))
      expect(prior.database).toBe(name)
      f=prior.fixture
    } else f = await arPortfolioFixture()
    process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS = f.organizationId
    process.env.AR_PORTFOLIO_AGING_ENABLED = "true"
  })
  afterAll(async () => {
    if (previousPilot === undefined) delete process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS
    else process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS = previousPilot
    if (previousEnabled === undefined) delete process.env.AR_PORTFOLIO_AGING_ENABLED
    else process.env.AR_PORTFOLIO_AGING_ENABLED = previousEnabled
    await db.$disconnect()
  })

  const read = (input: Omit<OpenItemsScope,"view"> = {}) => getOpenItemsDashboard({view:"receivables",asOf:f.asOf,recordedThrough:f.earlyRecordedThrough,...input},f.organizationId)
  async function independentLedger(recorded: string, locationId?:string) {
    return db.$queryRaw<{currency:string; total:string; count:number}[]>`
      WITH balances AS (
        SELECT d.id,d.currency,sum(e.debit-e.credit) AS balance FROM customer_ledger_entries e
        JOIN customer_receivable_documents d ON d.id=e."referenceId" AND d."organizationId"=e."organizationId" AND d."customerId"=e."customerId"
        JOIN sales_orders sale ON sale.id=d."sourceSalesOrderId" AND sale."organizationId"=d."organizationId"
        WHERE e."organizationId"=${f.organizationId} AND e."referenceType"=${CUSTOMER_RECEIVABLE_REFERENCE_TYPE}
          AND e."entryDate"<=(${new Date(f.asOf)}::timestamptz AT TIME ZONE 'UTC') AND e."createdAt"<=(${new Date(recorded)}::timestamptz AT TIME ZONE 'UTC')
          ${locationId?Prisma.sql`AND sale."locationId"=${locationId}`:Prisma.empty}
        GROUP BY d.id HAVING sum(e.debit-e.credit)>0
      ) SELECT currency,round(sum(balance),2)::text AS total,count(*)::int AS count FROM balances GROUP BY currency ORDER BY currency`
  }

  it("ties every currency to an independent ledger at both cutoffs and both sites", async () => {
    const beforeEffective = new Date(new Date(f.asOf).getTime()-2*86_400_000).toISOString()
    expect((await read({asOf:beforeEffective,recordedThrough:f.lateRecordedThrough})).records.total).toBe(f.earlyCount)
    await expect(read({recordedThrough:new Date(Date.now()+86400000).toISOString()})).rejects.toThrow(/future/)
    const postingTime = new Date(f.asOf).getTime()+86_400_000
    expect((await read({recordedThrough:new Date(postingTime-1).toISOString()})).records.total).toBe(f.earlyCount)
    expect((await read({recordedThrough:new Date(postingTime).toISOString()})).records.total).toBe(f.lateCount)
    for(const [cutoff,expected,count] of [[f.earlyRecordedThrough,f.earlyTotals,f.earlyCount],[f.lateRecordedThrough,f.lateTotals,f.lateCount]] as const) {
      const report = await read({recordedThrough:cutoff})
      expect(report.sourceDocumentCount).toBe(f.sourceCount)
      expect(report.records.total).toBe(count)
      expect(Object.fromEntries(report.currencies.map(c=>[c.currency,c.outstanding]))).toEqual(expected)
      expect(report.boundary).toEqual({asOf:f.asOf,recordedThrough:cutoff})
      for(const loc of [undefined,...f.locations.map(l=>l.id)]) {
        const scoped = loc ? await read({recordedThrough:cutoff,locationId:loc}) : report
        expect(scoped.currencies.map(c=>({currency:c.currency,total:c.outstanding,count:c.count}))).toEqual(await independentLedger(cutoff,loc))
      }
    }
  })

  it("seeks through all open records exactly once, binds search and queues, and rejects foreign scope", async () => {
    const first = await read({pageSize:10})
    const all = [...first.records.rows]
    let next = first.records.nextCursor
    while(next) {
      const row = await read({page:next.page, pageSize:10, after:next, revision:next.revision})
      expect(row.revision).toBe(first.revision)
      expect(row.currencies).toEqual(first.currencies)
      all.push(...row.records.rows)
      next = row.records.nextCursor
    }
    expect(new Set(all.map(r=>r.id)).size).toBe(f.earlyCount)
    expect(all.map(r=>r.id)).toEqual((await read({pageSize:50})).records.rows.map(r=>r.id))
    expect(all.find(r=>r.reference==="M11-INV-0002")).toMatchObject({state:"partial",outstanding:"30.10",allocated:"10.00"})
    expect((await read({search:f.customers[0].name})).records.total).toBe(20)
    expect((await read({search:"%_"})).records.total).toBe(0)
    const filtered = await read({search:"north traders",counterpartyId:f.customers[0].id,queue:"overdue"})
    expect(filtered.records.rows.every(r=>r.counterpartyId===f.customers[0].id && r.daysPastDue!>0)).toBe(true)
    expect(filtered.currencies).toEqual(first.currencies)
    await expect(read({page:2,pageSize:10,revision:first.revision,search:"north"})).rejects.toThrow(/changed/)
    const foreign = await db.organization.create({ data: { name:"Independent AR tenant",slug:f.key+"-foreign",requestedModules:[] } })
    const otherSite = await db.location.create({ data: { organizationId:foreign.id,code:"OTHER",name:"Other branch" } })
    const otherParty = await db.customer.create({ data: { organizationId:foreign.id,name:"Other customer" } })
    await expect(read({locationId:otherSite.id})).rejects.toThrow(/location not found/i)
    await expect(read({counterpartyId:otherParty.id})).rejects.toThrow(/customer not found/i)
  })

  it("keeps Sales Insights portfolio coverage, sale-location scope and complete elapsed days overdue", async () => {
    const current = await getSalesReceivables({organizationId:f.organizationId})
    expect(current.documentCount).toBe(f.sourceCount)
    expect(Object.fromEntries(current.currencies.map(currency=>[currency.currency,currency.outstanding]))).toEqual(f.lateTotals)
    const instant=new Date(new Date(f.asOf).getTime()-5*86_400_000+14*3_600_000)
    const site=f.locations[0].id
    const sales=await db.$transaction(tx=>readARSalesPositionInTx(tx,f.organizationId,"Africa/Douala",site,instant))
    const history=await getCustomerAROpenItems({organizationId:f.organizationId,locationId:site,asOf:instant,recordedThrough:instant,includeAllocations:false})
    for(const group of sales.currencies) {
      const expected=history.items.filter(i=>i.currency===group.currency && (i.status==="open" || i.status==="partial"))
      expect(group.count).toBe(expected.length)
      expect(group.overdue).toBe(expected.filter(i=>i.daysPastDue>0).reduce((sum,i)=>sum.plus(i.openAmount),new Prisma.Decimal(0)).toFixed(2))
    }
  })

  it("preserves a pinned page across a concurrent, later-recorded settlement; old live pages explicitly invalidate", async () => {
    const id = f.key+"-doc-3", hash = (s:string)=>createHash("sha256").update(s).digest("hex")
    const insertedAt = new Date()
    let ready!: () => void, finish!: () => void
    const staged = new Promise<void>(resolve => { ready = resolve }), release = new Promise<void>(resolve => { finish = resolve })
    const writer = db.$transaction(async tx=>{
      const doc=await tx.customerReceivableDocument.findUniqueOrThrow({where:{id},include:{lifecycleStates:{orderBy:{version:"desc"},take:1}}})
      await tx.customerLedgerEntry.create({data:{organizationId:f.organizationId,customerId:doc.customerId,type:"PAYMENT",debit:0,credit:doc.totalAmount,balanceAfter:0,description:"Late collection",
        referenceType:CUSTOMER_RECEIVABLE_REFERENCE_TYPE,referenceId:id,entryDate:new Date(f.asOf),createdAt:insertedAt}})
      await tx.customerReceivableDocumentState.create({data:{organizationId:f.organizationId,documentId:id,version:2,status:"PAID",paidAmount:doc.totalAmount,unpaidAmount:0,
        effectiveAt:new Date(f.asOf),actorId:f.actorId,sourceId:id+"-new",sourceType:"CUSTOMER_SETTLEMENT",previousStateHash:doc.lifecycleStates[0].stateHash,stateHash:hash(id+"-new"),evidenceHash:hash(id+"-e"),createdAt:insertedAt}})
      ready()
      await release
    }, {timeout:30000})
    // Capture both snapshots while the receipt is physically uncommitted in a separate transaction.
    await Promise.race([staged, writer])
    let pinned, current
    try {
      pinned = await read({pageSize:10})
      current = await getOpenItemsDashboard({view:"receivables",pageSize:10},f.organizationId)
    } finally { finish(); await writer }
    const frozen = await read({...pinned.boundary,page:2,pageSize:10,revision:pinned.revision,after:pinned.records.nextCursor})
    expect(frozen.records.total).toBe(f.earlyCount)
    await expect(getOpenItemsDashboard({view:"receivables",...current.boundary,page:2,pageSize:10,revision:current.revision},f.organizationId)).rejects.toThrow(/changed/)
    await expect(getOpenItemsDashboard({view:"receivables",page:2,pageSize:10,revision:current.revision},f.organizationId)).rejects.toThrow(/changed/)
    expect((await getOpenItemsDashboard({view:"receivables"},f.organizationId)).records.total).toBe(f.lateCount-1)
  })

  it("keeps complete reporting for a large admitted tenant when the switch is paused", async () => {
    process.env.AR_PORTFOLIO_AGING_ENABLED="false"
    try {
      const whole=await read(), bounded=await read({locationId:f.locations[0].id})
      expect(whole.records.total).toBe(f.earlyCount)
      expect(whole.currencies.map(c=>({currency:c.currency,total:c.outstanding,count:c.count}))).toEqual(await independentLedger(f.earlyRecordedThrough))
      expect(bounded.currencies.map(c=>({currency:c.currency,total:c.outstanding,count:c.count}))).toEqual(await independentLedger(f.earlyRecordedThrough,f.locations[0].id))
    } finally { process.env.AR_PORTFOLIO_AGING_ENABLED="true" }
  })

  it("denies the entire portfolio when a dated in-scope invoice lacks lifecycle evidence", async () => {
    const at=new Date(Date.now()-5000)
    const sale=await db.salesOrder.create({data:{organizationId:f.organizationId,customerId:f.customers[0].id,
      locationId:f.locations[0].id,orderNumber:f.key+"-missing-sale",subtotal:125,total:125}})
    await db.customerReceivableDocument.create({data:{organizationId:f.organizationId,customerId:f.customers[0].id,sourceSalesOrderId:sale.id,
      documentNumber:f.key+"-missing",issuedAt:at,invoiceDate:at,dueDate:at,paymentTermsDays:0,currency:"XAF",
      subtotal:125,taxAmount:0,totalAmount:125,initialUnpaidAmount:125,organizationSnapshot:{},customerSnapshot:{name:"No lifecycle evidence"},
      sourceSnapshot:{},documentHash:"a".repeat(64),sourceEvidenceHash:"b".repeat(64),metadataHash:"c".repeat(64),issuedById:f.actorId,createdAt:at}})
    await expect(getOpenItemsDashboard({view:"receivables"},f.organizationId)).rejects.toThrow(/lifecycle/)
    expect((await read()).records.total).toBe(f.earlyCount)
  })

  it("records database access paths and repeated complete-page timings at the fixture volume", async () => {
    if (process.env.AR_PORTFOLIO_TEST_DATABASE?.startsWith("stoquify_ar_portfolio_test_")) {
      await db.$executeRaw`ANALYZE customer_receivable_documents`
      await db.$executeRaw`ANALYZE customer_receivable_document_states`
      await db.$executeRaw`ANALYZE customers`
    }
    const first=await read({pageSize:10}), selection={organizationId:f.organizationId,timezone:"Africa/Douala",asOf:new Date(f.asOf),recordedThrough:new Date(f.earlyRecordedThrough),
      scope:openItemsScopeSchema.parse({view:"receivables",page:2,pageSize:10,after:first.records.nextCursor,revision:first.revision})}
    const summaries=await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${arPortfolioTotalsSql(selection)}`)
    const pages=await db.$queryRaw(Prisma.sql`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${arPortfolioPageSql(selection)}`)
    const timings:number[]=[]
    for(let run=0;run<7;run++) {
      const start=performance.now()
      expect((await read({page:2,pageSize:10,after:first.records.nextCursor,revision:first.revision})).records.rows).toHaveLength(10)
      timings.push(Number((performance.now()-start).toFixed(2)))
    }
    if(process.env.M11_CAPTURE_EVIDENCE==="1") {
      const dir=path.resolve(process.cwd(),".codex-tmp/m11-ar-aging")
      await mkdir(dir,{recursive:true})
      const stage=process.env.M11_PLAN_STAGE
      const file=stage==="before-index"||stage==="after-index"?`portfolio-${stage}.json`:"portfolio-evidence.json"
      await writeFile(path.join(dir,file),JSON.stringify({database:process.env.AR_PORTFOLIO_TEST_DATABASE,fixture:f,sourceCount:f.sourceCount,openCount:f.earlyCount,timings,summaries,pages},null,2))
    }
  })
})
