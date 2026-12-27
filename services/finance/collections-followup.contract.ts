import { z } from "zod"

const id = z.string().trim().min(1).max(191)
const date = z.string().date()
export const collectionsFollowupDocumentSchema = z.object({ customerId: id, documentId: id }).strict()
export const collectionsFollowupQueueSchema = z
  .object({
    after: id.optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict()
export const collectionsFollowupCommandSchema = collectionsFollowupDocumentSchema
  .extend({
    ownerId: id,
    nextContactDate: date,
    responseId: id.nullable(),
    note: z.string().trim().min(3).max(1000),
    expectedRevision: z.number().int().nonnegative(),
    requestId: z.string().uuid(),
  })
  .strict()
export type CollectionsFollowupScope = {
  organizationId: string
  actorId: string
  sessionId: string
  sessionToken: string
}
export type CollectionsFollowupCommand = z.infer<typeof collectionsFollowupCommandSchema>
export type CollectionsFollowupDocument = z.infer<typeof collectionsFollowupDocumentSchema>
export type CollectionsFollowupQueueInput = z.infer<typeof collectionsFollowupQueueSchema>
export type CollectionsFollowupResponse = {
  id: string
  type: "PROMISE_TO_PAY" | "DISPUTE"
  amount: string
  promisedFor: string | null
  eligible: boolean
  reviewReason: string | null
}
export type CollectionsFollowupHistory = {
  revision: number
  actorName: string
  ownerName: string
  nextContactDate: string
  note: string
  recordedAt: string
}
export type CollectionsFollowupCashEntry = {
  allocationId: string
  settlementNumber: string
  settlementDate: string
  amount: string
  reversalDate: string | null
}
export type CollectionsFollowupCash = {
  fulfilledOnTime: boolean
  byDeadline: string
  afterDeadline: string
  reversed: string
  entries: CollectionsFollowupCashEntry[]
  entryCount: number
}
export type CollectionsFollowupView = CollectionsFollowupDocument & {
  customerName: string
  documentNumber: string
  currency: string
  openAmount: string
  invoicePaidByCash: boolean
  businessDate: string
  timezone: string
  canManage: boolean
  available?: boolean
  writesPaused?: boolean
  collectors: { id: string; name: string }[]
  responses: CollectionsFollowupResponse[]
  followup: null | {
    id: string
    revision: number
    ownerId: string
    ownerName: string
    nextContactDate: string
    responseId: string | null
    note: string
  }
  cash: CollectionsFollowupCash | null
  history: CollectionsFollowupHistory[]
}
export type CollectionsFollowupQueue = {
  canManage: boolean
  businessDate: string
  available?: boolean
  writesPaused?: boolean
  nextCursor: string | null
  rows: Array<
    CollectionsFollowupDocument & {
      customerName: string
      documentNumber: string
      ownerId: string
      ownerName: string
      nextContactDate: string
      revision: number
    }
  >
}
export type CollectionsFollowupReceipt = { id: string; revision: number; replayed: boolean }
