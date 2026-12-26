/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { custodyAuthority } from "../transfer-custody-authority"
import { transferShortagesEnabled } from "../transfer-tracking-feature"
import { readTransferShortages } from "../transfer-shortage.service"
jest.mock("@/prisma/db", () => ({db: {$transaction: jest.fn()}}))
jest.mock("../transfer-custody-authority", () => ({custodyAuthority: jest.fn()}))
jest.mock("../transfer-tracking-feature", () => ({transferShortagesEnabled: jest.fn()}))
jest.mock("../transfer-loss-accounting.service", () => ({postTransferLossJournalInTx: jest.fn()}))
const d = (value: number|string) => new Prisma.Decimal(value)
const now = new Date("2026-11-20T09:00:00Z")
const target = {organizationId:"org",transferId:"t"}
const scope = {organizationId:"org",actorId:"finance",sessionId:"session",sessionToken:"fixture"}
const allocation = {dispatchedQuantity:d(3),dispatchedValue:d("299.99"),receivedQuantity:d(1),receivedValue:d(100),disposedQuantity:d(0),disposedValue:d(0),currency:"XAF"}
const step = (operation: string, actorId: string, name: string) => ({
  id:actorId, operation, actorId, occurredAt:now, reason:"count checked", actor:{firstName:name,lastName:"",name:null},
})
const confirmed = {
  id:"case",allocationId:"a",quantity:d(1),status:"CONFIRMED",reportedById:"receiver",confirmedById:"manager",
  confirmedReceived:d(1),confirmedDisposed:d(0),allocation,adjustmentId:null,periodId:null,journalEntryId:null,
  events:[step("REPORT","receiver","Receiver"),step("CONFIRM","earlier","Prior investigator"),step("CONFIRM","manager","Inventory manager")],
}
type StoredCase = Omit<typeof confirmed, "adjustmentId" | "journalEntryId" | "periodId"> & {
  adjustmentId: string | null; journalEntryId: string | null; periodId: string | null; postedValue?: Prisma.Decimal
}
function records(c: StoredCase, actorId = "finance", canApprove = false) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValueOnce([{ id:"t",status:"IN_TRANSIT",updatedAt:now,destinationManager:null,sourceManager:null }])
      .mockResolvedValue([{id:"earlier",reviewedQuantity:"1.000",carryingValue:"100.00"},{id:"manager",reviewedQuantity:"1.000",carryingValue:"99.99"}]),
    stockTransferShortage: { findMany: jest.fn().mockResolvedValue([c]) },
  }
  ;(db.$transaction as jest.Mock).mockImplementation((run) => run(tx))
  ;(custodyAuthority as jest.Mock).mockResolvedValue({ actorId, site:null, canRequest:canApprove,canApprove,permissions:["accounting.journal.post"] })
  return readTransferShortages(target, {...scope,actorId})
}
beforeEach(() => {
  jest.clearAllMocks()
  ;(transferShortagesEnabled as jest.Mock).mockReturnValue(true)
})
it("retains audit actors and shows finance the original residual share", async () => {
  const {cases} = await records(confirmed)
  expect(cases[0]).toMatchObject({value:"99.99",currency:"XAF",allowedOperations:["WRITE_OFF"],events:[
    expect.objectContaining({operation:"REPORT",actorId:"receiver",actorName:"Receiver"}),
    expect.objectContaining({actorId:"earlier",actorName:"Prior investigator",carryingValue:"100.00"}),
    expect.objectContaining({actorId:"manager",actorName:"Inventory manager",carryingValue:"99.99"}),
  ]})
  expect((await records(confirmed,"earlier")).cases[0].allowedOperations).toEqual([])
})
it("requires renewed review after a partial recovery, and keeps dismiss available when all goods are found", async () => {
  const partial = {...confirmed,allocation:{...allocation,receivedQuantity:d(2),receivedValue:d("199.99")}}
  expect((await records(partial,"manager",true)).cases[0]).toMatchObject({value:"100.00",allowedOperations:["CONFIRM","DISMISS"]})
  expect((await records(partial)).cases[0].allowedOperations).toEqual([])
  const found = {...confirmed,allocation:{...allocation,receivedQuantity:d(3),receivedValue:d("299.99")}}
  expect((await records(found,"manager",true)).cases[0]).toMatchObject({value:null,allowedOperations:["DISMISS"]})
})
it("retains posted evidence after the feature is paused", async () => {
  ;(transferShortagesEnabled as jest.Mock).mockReturnValue(false)
  const posted = {...confirmed,status:"WRITTEN_OFF",postedValue:d(100),adjustmentId:"adj",journalEntryId:"journal",periodId:"period"}
  const result = await records(posted)
  expect(result).toMatchObject({enabled:false,canReport:false,cases:[{status:"WRITTEN_OFF",value:"100.00",adjustmentId:"adj",journalEntryId:"journal",periodId:"period",allowedOperations:[]}]})
})
