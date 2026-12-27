import { z } from "zod"

const id = z.string().trim().min(1).max(191)
const amount = z.string().trim().regex(/^\d{1,12}(?:\.\d{1,2})?$/).refine(value => /[1-9]/.test(value))
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const reason = z.string().trim().min(3).max(500)
const commandId = z.string().uuid()
const change = { creditId: id, effectiveDate: date, reason, commandId }

export const creditDocument = z.object({ organizationId: id, userId: id, customerId: id, documentId: id }).strict()
export const creditActor = creditDocument.pick({ organizationId: true, userId: true })
export const creditQueue = creditActor.extend({ after: id.optional() }).strict()
export const creditCommand = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("propose"), customerId: id, paymentTransactionId: id,
    allocations: z.array(z.object({ documentId: id, amount }).strict()).min(1).max(50), effectiveDate: date, reason, commandId }).strict(),
  z.object({ kind: z.literal("approve"), creditId: id, commandId }).strict(),
  z.object({ kind: z.literal("decline"), creditId: id, reason, commandId }).strict(),
  z.object({ kind: z.literal("apply"), ...change, documentId: id, amount }).strict(),
  z.object({ kind: z.literal("undo"), ...change, applicationId: id }).strict(),
  z.object({ kind: z.literal("reverse"), ...change }).strict(),
])
export type CreditCommand = z.infer<typeof creditCommand>
export type CreditDocument = z.infer<typeof creditDocument>
