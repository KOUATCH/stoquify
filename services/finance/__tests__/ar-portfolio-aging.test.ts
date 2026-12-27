/** @jest-environment node */
import type { Prisma } from "@prisma/client"
import { openItemsScopeSchema } from "../open-items-dashboard.contract"
import { readARPortfolioInTx, useCompleteARPortfolio } from "../ar-portfolio-aging.service"
const now = new Date("2026-11-20T12:00:00Z")
const organization = { id:"org", name:"Test portfolio", timezone:"Africa/Douala", currency:"XAF" }
const record = { id:"invoice", dueDate:now.toISOString() }
const totals = { sourceDocumentCount:1500, invalid:false, invalidCurrency:false, availableCurrencies:["XAF"],
  queueCounts:{all:13,overdue:0,due7:0,due30:0,unknown:0,unverified:0}, currencies:[], filtered:13, digest:"digest" }
const selection = (input: Record<string,unknown> = {}) => ({organizationId:"org",timezone:organization.timezone,asOf:now,recordedThrough:now,
  scope:openItemsScopeSchema.parse({view:"receivables",pageSize:10,...input})})
function store(value=totals) {
  const raw=jest.fn().mockResolvedValueOnce([value]).mockResolvedValue([record])
  return { raw, tx:{ $queryRaw:raw, customer:{findFirst:jest.fn().mockResolvedValue({id:"customer"})} } as unknown as Prisma.TransactionClient }
}
it("rejects missing or corrupt state before returning records or financial amounts",async()=>{
  const {raw,tx}=store({...totals,invalid:true})
  await expect(readARPortfolioInTx(tx,selection(),organization,[],now)).rejects.toThrow(/inconsistent/)
  expect(raw).toHaveBeenCalledTimes(1)
})
it("returns financial cutoffs, validates continuation revision and requires one after the first page",async()=>{
  const first=await readARPortfolioInTx(store().tx,selection(),organization,[],now)
  expect(first.boundary).toEqual({asOf:now.toISOString(),recordedThrough:now.toISOString()})
  expect(first.records.nextCursor).toMatchObject({id:record.id,revision:first.revision,page:2})
  const stale=store({...totals,digest:"changed"})
  await expect(readARPortfolioInTx(stale.tx,selection({page:2,revision:first.revision}),organization,[],now)).rejects.toThrow(/changed/)
  expect(stale.raw).toHaveBeenCalledTimes(1)
  const absent=store()
  await expect(readARPortfolioInTx(absent.tx,selection({page:2}),organization,[],now)).rejects.toThrow(/revision/)
  expect(absent.raw).not.toHaveBeenCalled()
})
it("keeps the pilot opt-in exact, retains the proven complete path on overflow, and leaves small rollback populations supported",async()=>{
  const originalIds=process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS,originalEnabled=process.env.AR_PORTFOLIO_AGING_ENABLED
  const probe=jest.fn(),tx={customerReceivableDocument:{findFirst:probe}} as unknown as Prisma.TransactionClient
  try {
    process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS="org-other";process.env.AR_PORTFOLIO_AGING_ENABLED="true"
    expect(await useCompleteARPortfolio(tx,"org",undefined,now,now)).toBe(false)
    process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS="one, org "
    expect(await useCompleteARPortfolio(tx,"org",undefined,now,now)).toBe(true)
    expect(probe).not.toHaveBeenCalled()
    process.env.AR_PORTFOLIO_AGING_ENABLED="false";probe.mockResolvedValueOnce({id:"1001"}).mockResolvedValueOnce(null)
    expect(await useCompleteARPortfolio(tx,"org","branch",now,now)).toBe(true)
    expect(await useCompleteARPortfolio(tx,"org","branch",now,now)).toBe(false)
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({skip:1000,where:expect.objectContaining({organizationId:"org",sourceSalesOrder:{organizationId:"org",locationId:"branch"}})}))
  }finally{
    if(originalIds===undefined)delete process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS;else process.env.AR_PORTFOLIO_AGING_PILOT_ORG_IDS=originalIds
    if(originalEnabled===undefined)delete process.env.AR_PORTFOLIO_AGING_ENABLED;else process.env.AR_PORTFOLIO_AGING_ENABLED=originalEnabled
  }
})
