import type { PrismaClient } from "@prisma/client"
import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import path from "node:path"

type Login = { email: string; password: string }
export type RemittanceFixture = {
  organizationId: string
  customerId: string
  collector: Login
  reviewer: Login
  first: { id: string; number: string }
  second: { id: string; number: string }
  receipt: { id: string; reference: string }
  remainderReceipt: { id: string; reference: string }
  originalStatementId: string
  foreign: {
    organizationId: string; customerId: string; collector: Login
    first: { id: string; number: string }; second: { id: string; number: string }
    receiptId: string; euroReceipt: { id: string; reference: string }
  }
}

export function remittanceManifest() {
  const file = path.resolve(process.env.M12_REMITTANCE_BROWSER_MANIFEST ?? "")
  assert.equal(path.dirname(file), path.resolve(tmpdir()))
  assert.match(path.basename(file), /^stoquify-remittance-[a-f0-9-]+\.json$/)
  return file
}

/** All projections use the isolated tenant; amounts are preserved as decimal strings. */
export async function remittanceFinancialState(db: PrismaClient, scope: {
  organizationId: string; customerId: string; invoiceIds: string[]; receiptId: string;
}) {
  const { organizationId, customerId, invoiceIds, receiptId } = scope
  const [payment, customer, invoiceStates, ledger, journals, settlements, allocations, batches] = await db.$transaction([
    db.paymentTransaction.findFirstOrThrow({ where:{organizationId,id:receiptId}, select:{
      id:true, state:true, amount:true, currencyCode:true, sourceType:true, sourceId:true, ledgerPostingBatchId:true,
      legacyPaymentId:true, providerAuthorityEventId:true, confirmedAt:true, updatedAt:true,
    } }),
    db.customer.findFirstOrThrow({where:{organizationId,id:customerId},select:{currentBalance:true}}),
    db.customerReceivableDocumentState.findMany({where:{organizationId,documentId:{in:invoiceIds}},orderBy:[{documentId:"asc"},{version:"asc"}],
      select:{documentId:true,version:true,paidAmount:true,unpaidAmount:true,status:true,metadata:true}}),
    db.customerLedgerEntry.findMany({where:{organizationId,customerId},orderBy:{id:"asc"},
      select:{id:true,referenceId:true,referenceType:true,type:true,debit:true,credit:true,balanceAfter:true}}),
    db.journalEntry.findMany({where:{organizationId},orderBy:{id:"asc"},
      select:{id:true,status:true,lines:{orderBy:{id:"asc"},select:{id:true,accountId:true,debit:true,credit:true}}}}),
    db.customerSettlement.count({where:{organizationId,customerId}}),
    db.customerSettlementAllocation.count({where:{organizationId,customerSettlement:{customerId}}}),
    db.ledgerPostingBatch.count({where:{organizationId}}),
  ])
  return {payment,customer,invoiceStates,ledger,journals,settlements,allocations,batches}
}
