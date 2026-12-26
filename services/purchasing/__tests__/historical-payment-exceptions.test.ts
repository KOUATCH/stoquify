import { Prisma } from "@prisma/client"
import { historicalPaymentExceptionsInTx } from "../historical-payment-exceptions"

const now = new Date("2026-11-20T12:00:00Z")
const payment = { id:"p", paymentNumber:"AP-1", supplier:{name:"Supplier"}, method:"CHEQUE", amount:new Prisma.Decimal(100), currency:"XAF",
  status:"RELEASED",paymentDate:now,createdAt:now,requestedById:"requester",approvedAt:now,approvedById:"approver",releasedAt:now,releasedById:"recorder",ledgerPostingBatchId:"batch" }
const owner={id:"manager",organizationId:"tenant",firstName:"Ola",lastName:"N",isActive:true,isVerified:true,emailVerified:true,isLocked:false,lockedUntil:null,
  roles:[{permissions:["payments.reconciliation.read","payments.reconciliation.exception.resolve","accounting.journal.read"]}]}
const db={$queryRaw:jest.fn(),supplierPayment:{findMany:jest.fn()},paymentException:{findMany:jest.fn()}}
const tx=db as unknown as Prisma.TransactionClient
beforeEach(()=>{jest.resetAllMocks();db.$queryRaw.mockResolvedValue([{id:"p",requiresBinding:false}]);db.supplierPayment.findMany.mockResolvedValue([payment])})
it("retains scoped original attribution, and names the existing eligible exception owner",async()=>{
  db.paymentException.findMany.mockResolvedValue([{id:"exception",owner}])
  const result=await historicalPaymentExceptionsInTx(tx,"tenant","AP")
  expect(result.rows[0]).toMatchObject({id:"p",method:"CHEQUE",reasonCode:"UNSUPPORTED_METHOD",nextActionCode:"TREASURY_REVIEW",owner:{id:"manager",name:"Ola N"},history:{recordedById:"recorder",postingBatchId:"batch"}})
  expect(db.supplierPayment.findMany.mock.calls[0][0].where).toMatchObject({organizationId:"tenant",supplier:{organizationId:"tenant"}})
})
it.each([[],[{id:"one",owner:{...owner,organizationId:"foreign"}}],[{id:"one",owner:{...owner,roles:[]}}],[{id:"one",owner},{id:"two",owner}]])("routes unassigned or ambiguous cases to the treasury manager role",async(...records)=>{
  db.paymentException.findMany.mockResolvedValue(records)
  const result=await historicalPaymentExceptionsInTx(tx,"tenant","")
  expect(result.rows[0].owner).toEqual({id:null,name:"Treasury manager",role:"Treasury manager"})
})
