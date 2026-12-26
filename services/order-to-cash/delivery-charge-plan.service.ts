import "server-only"
import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { db } from "@/prisma/db"
import {
  BusinessRuleError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/services/_shared/action-errors"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { lockAuthorizedOrder } from "./delivery-order.service"
import type { DeliveryActor } from "./delivery-authority"
import { tradeDeliveryReleasesPaused } from "./delivery-release-control"

const id = z.string().trim().min(1).max(191)
const money = z
  .string()
  .regex(/^\d{1,12}(?:\.\d{1,2})?$/)
  .transform((s) => new Prisma.Decimal(s).toFixed(2))
export const prepareDeliveryChargePlanSchema = z
  .object({
    commandId: id,
    salesOrderId: id,
    reference: id,
    currency: z.string().regex(/^[A-Z]{3}$/),
    agreedTotal: money,
    lines: z
      .array(
        z
          .object({
            salesOrderLineId: id,
            freight: money,
            freightTax: money,
            taxReference: z.string().trim().max(191),
          })
          .strict(),
      )
      .min(1)
      .max(500),
  })
  .strict()
export const approveDeliveryChargePlanSchema = z
  .object({ commandId: id, salesOrderId: id, planId: id })
  .strict()
type Prepare = z.input<typeof prepareDeliveryChargePlanSchema>
type Approve = z.input<typeof approveDeliveryChargePlanSchema>
type Tx = Prisma.TransactionClient
const review = (reason: string) => new BusinessRuleError(reason, "REVIEW_REQUIRED")
function requireAdmission() {
  if (process.env.TRADE_CHARGE_PLAN_REVIEW_ENABLED !== "true" || tradeDeliveryReleasesPaused())
    throw review("New delivery charge plans and approvals are paused.")
}

async function guarded<T>(run: (tx: Tx) => Promise<T>) {
  try {
    return await db.$transaction(run, { timeout: 30000 })
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2010" && e.meta?.code === "23514")
      throw review(
        "The charge plan does not reconcile to the original draft or its independent approval. Review the order terms.",
      )
    throw e
  }
}

export async function prepareDeliveryChargePlan(actor: DeliveryActor, input: Prepare) {
  const data = prepareDeliveryChargePlanSchema.parse(input)
  const lines = [...data.lines].sort((a, b) =>
    a.salesOrderLineId < b.salesOrderLineId ? -1 : a.salesOrderLineId > b.salesOrderLineId ? 1 : 0,
  )
  if (new Set(lines.map((l) => l.salesOrderLineId)).size !== lines.length)
    throw review("Specify each original delivery line once.")
  if (lines.some((l) => (l.freight === "0.00" ? l.freightTax !== "0.00" : !l.taxReference)))
    throw review("Each freight charge requires its explicit tax reference, including an exempt charge.")
  const freight = lines.reduce((s, l) => s.plus(l.freight), new Prisma.Decimal(0))
  const tax = lines.reduce((s, l) => s.plus(l.freightTax), new Prisma.Decimal(0))
  if (freight.lte(0)) throw review("A charge plan requires an agreed nonzero freight amount.")
  const digest = hashBusinessPayload({ ...data, lines })
  return guarded(async (tx) => {
    await lockAuthorizedOrder(tx, actor, data.salesOrderId, "sales.orders.update")
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.organizationId, data.commandId])},0))::text`
    const [saved] = await tx.$queryRaw<
      { id: string; salesOrderId: string; commandHash: string; preparedById: string }[]
    >`
      SELECT id,"salesOrderId","commandHash","preparedById" FROM delivery_order_charge_plans WHERE "organizationId"=${actor.organizationId} AND "commandId"=${data.commandId}`
    if (saved) {
      if (
        saved.preparedById !== actor.actorId ||
        saved.salesOrderId !== data.salesOrderId ||
        saved.commandHash !== digest
      )
        throw new ConflictError("The preparation reference already identifies a different charge plan.")
      return { planId: saved.id, replayed: true }
    }
    requireAdmission()
    const order = await tx.salesOrder.findFirstOrThrow({
      where: { id: data.salesOrderId, organizationId: actor.organizationId },
      select: {
        id: true,
        locationId: true,
        total: true,
        status: true,
        organization: { select: { currency: true } },
      },
    })
    if (
      order.status !== "DRAFT" ||
      data.currency !== order.organization.currency ||
      !order.total.plus(freight).plus(tax).eq(data.agreedTotal)
    )
      throw review("The draft, currency and agreed total must reconcile to merchandise, freight and its tax.")
    const planId = randomUUID()
    await tx.$executeRaw`INSERT INTO delivery_order_charge_plans(id,"organizationId","salesOrderId","locationId","preparedById","commandId","commandHash",currency,reference,"originalBasis",charges,freight,"freightTax","agreedTotal")
      VALUES(${planId},${actor.organizationId},${order.id},${order.locationId},${actor.actorId},${data.commandId},${digest},${data.currency},${data.reference},'{}'::jsonb,${JSON.stringify(lines)}::jsonb,${freight},${tax},${new Prisma.Decimal(data.agreedTotal)})`
    return { planId, replayed: false }
  })
}

export async function approveDeliveryChargePlan(actor: DeliveryActor, input: Approve) {
  const data = approveDeliveryChargePlanSchema.parse(input)
  return guarded(async (tx) => {
    await lockAuthorizedOrder(tx, actor, data.salesOrderId, "accounting.journal.post")
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([actor.organizationId, data.commandId])},0))::text`
    const [saved] = await tx.$queryRaw<
      { planId: string; commandId: string; approvedById: string; salesOrderId: string }[]
    >`
      SELECT "planId","commandId","approvedById","salesOrderId" FROM delivery_order_charge_approvals WHERE "organizationId"=${actor.organizationId}
        AND ("salesOrderId"=${data.salesOrderId} OR "commandId"=${data.commandId}) ORDER BY "planId" LIMIT 1`
    if (saved) {
      if (
        saved.planId !== data.planId ||
        saved.salesOrderId !== data.salesOrderId ||
        saved.approvedById !== actor.actorId ||
        saved.commandId !== data.commandId
      )
        throw new ConflictError("An independent charge approval already exists for this order or reference.")
      return { planId: saved.planId, replayed: true }
    }
    requireAdmission()
    const [plan] = await tx.$queryRaw<{ preparedById: string; current: boolean }[]>`
      SELECT "preparedById","originalBasis"=delivery_charge_original_basis("salesOrderId") AS current
        FROM delivery_order_charge_plans WHERE id=${data.planId} AND "organizationId"=${actor.organizationId} AND "salesOrderId"=${data.salesOrderId}`
    if (!plan) throw new NotFoundError("Charge plan was not found for this order.")
    if (plan.preparedById === actor.actorId)
      throw new ForbiddenError("A different Finance user must approve the charge plan.")
    if (!plan.current) throw review("The original delivery pricing or currency changed after preparation.")
    await tx.$executeRaw`INSERT INTO delivery_order_charge_approvals("planId","organizationId","salesOrderId","approvedById","commandId")
      VALUES(${data.planId},${actor.organizationId},${data.salesOrderId},${actor.actorId},${data.commandId})`
    return { planId: data.planId, replayed: false }
  })
}
