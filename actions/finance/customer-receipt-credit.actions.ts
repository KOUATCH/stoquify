"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { requireSession } from "@/lib/security/auth-session"
import { requireAnyPermission } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { err, ok } from "@/services/_shared/action-response"
import { ForbiddenError } from "@/services/_shared/action-errors"
import { protect, type ProtectedActionContext } from "@/services/_shared/protect"
import {
  applyCustomerReceiptCredit, approveCustomerReceiptCredit, declineCustomerReceiptCredit, listPendingCustomerReceiptCredits,
  proposeCustomerReceiptCredit, readCustomerReceiptCreditWorkbench, reverseCustomerReceiptCredit,
  undoCustomerReceiptCreditApplication,
} from "@/services/accounting/customer-receipt-credit.service"
import { creditActor, creditQueue, creditDocument, creditCommand, type CreditCommand } from "./customer-receipt-credit.contract"

const moduleRead = { moduleSlug: "finance", surface: "actions/finance/customer-receipt-credit.actions.ts",
  surfaceType: "action", accessIntent: "read", mode: "enforce", audit: true } as const
const commandEnvelope = creditDocument.extend({ command: creditCommand }).strict()

async function actorFor(ctx: ProtectedActionContext, expected: z.infer<typeof creditActor>) {
  const claims = ctx.freshAuth?.claims ?? (await requireSession()).claims
  if (expected.organizationId !== ctx.orgId || expected.userId !== ctx.userId ||
    claims.tenantId !== ctx.orgId || claims.userId !== ctx.userId) throw new ForbiddenError("The Finance workspace changed.")
  return { organizationId: ctx.orgId, actorId: ctx.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
}

async function read(input: unknown) {
  try {
    const { after, ...scope } = creditDocument.extend({ after: creditQueue.shape.after }).strict().parse(input)
    const ctx = await requireAnyPermission(["finance.receivables.read", "finance.read"], { resource: "CustomerReceiptCredit" })
    const actor = await actorFor(ctx, scope)
    const admission = await observeModuleAccess({ ...moduleRead, organizationId: ctx.orgId, userId: ctx.userId, actorPermissions: ctx.permissions })
    if (!admission.allowed) throw new ForbiddenError("Finance is unavailable in this workspace.")
    const view = await readCustomerReceiptCreditWorkbench(actor, { customerId: scope.customerId, documentId: scope.documentId, after })
    return ok({ ...scope, view })
  } catch (cause) { return err(cause) }
}
const list = protect({ permission: "accounting.journal.post", auditResource: "CustomerReceiptCredit", module: moduleRead },
  async (input: unknown, ctx) => {
    const { after, ...scope } = creditQueue.parse(input)
    const rows = await listPendingCustomerReceiptCredits(await actorFor(ctx, scope), { after })
    return { ...scope, rows: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99].creditId : null }
  })

function protectedCommand(permission: string) {
  return protect({ permission, auditResource: "CustomerReceiptCredit", auditAllowed: true, freshAuth: { maxAgeSeconds: 300 },
    module: { ...moduleRead, accessIntent: "write" } }, async (input: unknown, ctx) => {
    const { command, ...scope } = commandEnvelope.parse(input)
    const actor = { ...await actorFor(ctx, scope), expectedCustomerId: scope.customerId }
    if (command.kind === "propose" && (command.customerId !== scope.customerId ||
      !command.allocations.some(line => line.documentId === scope.documentId))) throw new ForbiddenError("The selected invoice changed.")
    if (command.kind === "apply" && command.documentId !== scope.documentId) throw new ForbiddenError("The selected invoice changed.")
    const result = await execute(actor, command)
    revalidatePath("/[locale]/dashboard/finance/receivables", "page")
    revalidatePath("/[locale]/dashboard/finance/receivables/history", "page")
    revalidatePath("/[locale]/dashboard/accounting", "layout")
    return { ...scope, result }
  })
}

async function execute(actor: Awaited<ReturnType<typeof actorFor>>, command: CreditCommand) {
  // Each native command verifies the live session, document, independent actor and site in its own transaction.
  switch (command.kind) {
    case "propose": { const { kind, ...input } = command; return proposeCustomerReceiptCredit(actor, input) }
    case "approve": { const { kind, ...input } = command; return approveCustomerReceiptCredit(actor, input) }
    case "decline": { const { kind, ...input } = command; return declineCustomerReceiptCredit(actor, input) }
    case "apply": { const { kind, ...input } = command; return applyCustomerReceiptCredit(actor, input) }
    case "undo": { const { kind, ...input } = command; return undoCustomerReceiptCreditApplication(actor, input) }
    case "reverse": { const { kind, ...input } = command; return reverseCustomerReceiptCredit(actor, input) }
  }
}
const propose = protectedCommand("finance.receivables.collect")
const finance = protectedCommand("accounting.journal.post")
const reverse = protectedCommand("finance.receivables.reverse")

export async function readCustomerReceiptCreditAction(input: unknown) { return read(input) }
export async function listPendingCustomerReceiptCreditsAction(input: unknown) { return list(input) }
export async function saveCustomerReceiptCreditAction(input: z.input<typeof commandEnvelope>) {
  switch (input?.command?.kind) {
    case "propose": return propose(input)
    case "reverse": return reverse(input)
    default: return finance(input)
  }
}
