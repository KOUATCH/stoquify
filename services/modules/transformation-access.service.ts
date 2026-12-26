import "server-only"
import type { Prisma } from "@prisma/client"
import { hasRbacPermission } from "@/lib/security/rbac-permissions"
import { ConflictError, ForbiddenError } from "@/services/_shared/action-errors"
import { readDeliveryActorInTx, type DeliveryActor } from "@/services/order-to-cash/delivery-authority"
import { reviewStockQualificationInTx } from "@/services/inventory/stock-qualification.service"
import { getModuleAdmissionInTx, lockModuleAdmissionPolicyInTx } from "./module-admission.service"

const modules = {
  trade_quotes: "sales",
  buyer_session: "sales",
  stock_claims: "inventory",
  external_commands: "payment_reconciliation",
} as const
type Client = Prisma.TransactionClient
export type TransformationScope = {
  organizationId: string
  locationId: string
  capability: keyof typeof modules
}
type Mode = "OPEN" | "DRAIN" | "CLOSED"
type Revision = { revision: number; mode: Mode; actorId: string; decisionRef: string; qualificationHash: string | null; stockCountSessionId: string | null }

async function currentPolicy(tx: Client, scope: TransformationScope) {
  const [policy] = await tx.$queryRaw<Revision[]>`
    SELECT revision, mode, "actorId", "decisionRef",to_jsonb(p)->>'qualificationHash' AS "qualificationHash",
      to_jsonb(p)->>'stockCountSessionId' AS "stockCountSessionId" FROM transformation_policies p
    WHERE "organizationId"=${scope.organizationId} AND "locationId"=${scope.locationId}
      AND capability=${scope.capability} AND "moduleSlug"=${modules[scope.capability]}
    ORDER BY revision DESC LIMIT 1 FOR SHARE`
  return policy
}

// Existing reservations remain on their original path until a branch first opts in.
// Even with the runtime switch off, a previously enrolled branch cannot bypass a pause.
export async function isTransformationConfiguredInTx(tx: Client, scope: TransformationScope) {
  const [catalog] = await tx.$queryRaw<{ installed: boolean }[]>`
    SELECT to_regclass('transformation_policies') IS NOT NULL AS installed`
  if (!catalog?.installed) return false
  await tx.$queryRaw`SELECT id FROM organizations WHERE id=${scope.organizationId} FOR SHARE`
  return !!await currentPolicy(tx, scope)
}

async function activeSite(tx: Client, scope: TransformationScope, managerId?: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT l.id FROM organizations o JOIN locations l ON o.id=l."organizationId"
    WHERE o.id=${scope.organizationId} AND l.id=${scope.locationId}
      AND o."isActive" AND o."deletedAt" IS NULL AND l."isActive" AND l."deletedAt" IS NULL
      AND (${managerId ?? null}::text IS NULL OR l."managerId"=${managerId ?? null}::text)
      AND (${scope.capability}::text <> 'stock_claims' OR l.type IN ('STORE','WAREHOUSE','DISTRIBUTION_CENTER','MANUFACTURING'))
    FOR SHARE OF o,l`
  return rows.length === 1
}

// Additional admission only. Domain callers still authenticate staff, buyers or providers.
export async function isTransformationEnabledInTx(tx: Client, scope: TransformationScope) {
  if (process.env.STOQUIFY_TRANSFORMATION_ENABLED !== "1" ||
      !Object.hasOwn(modules, scope.capability) || !await activeSite(tx, scope)) return false
  const moduleSlug = modules[scope.capability]
  const policy = await currentPolicy(tx, scope)
  if (policy?.mode !== "OPEN" || (scope.capability === "stock_claims" && !policy.qualificationHash)) return false
  const admission = await getModuleAdmissionInTx(tx, {
    organizationId: scope.organizationId, moduleSlug, operation: scope.capability,
  })
  if (!admission.allowed) return false
  const grants = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM tenant_module_grants
    WHERE "organizationId"=${scope.organizationId} AND "moduleSlug"=${moduleSlug}
      AND status='active' AND NOT "readOnly" AND NOT trial
      AND ("startsAt" IS NULL OR "startsAt" <= clock_timestamp() AT TIME ZONE 'UTC')
      AND ("endsAt" IS NULL OR "endsAt" > clock_timestamp() AT TIME ZONE 'UTC')
    FOR SHARE`
  return grants.length === 1
}

export async function reviseTransformationPolicyInTx(
  tx: Client,
  input: DeliveryActor & TransformationScope & {
    expectedRevision: number; mode: Mode; decisionRef: string
    stockReview?: { countSessionId: string; qualificationHash: string }
  },
) {
  await lockModuleAdmissionPolicyInTx(tx, input.organizationId)
  const { permissions, siteScope } = await readDeliveryActorInTx(tx, input)
  if (!hasRbacPermission(permissions, "*") || !Object.hasOwn(modules, input.capability) ||
      !["OPEN", "DRAIN", "CLOSED"].includes(input.mode) || !/^[\w.-]{3,100}$/.test(input.decisionRef) ||
      !await activeSite(tx, input, siteScope?.managerId)) throw new ForbiddenError("Policy change denied.")
  const previous = await currentPolicy(tx, input)
  const stock = input.capability === "stock_claims"
  if (stock && input.mode === "OPEN" && previous?.mode === "OPEN" && input.stockReview &&
      previous.revision === input.expectedRevision + 1 && previous.actorId === input.actorId &&
      previous.decisionRef === input.decisionRef && previous.stockCountSessionId === input.stockReview.countSessionId &&
      previous.qualificationHash === input.stockReview.qualificationHash)
    return { revision: previous.revision, mode: previous.mode }
  if ((previous?.revision ?? 0) !== input.expectedRevision || (!previous && input.mode === "DRAIN"))
    throw new ConflictError("Review the current policy before changing it.")
  const revision = input.expectedRevision + 1
  if (stock && !previous && input.mode !== "OPEN")
    throw new ConflictError("A branch must qualify before joining the stock claim program.")
  if (stock && input.mode === "OPEN") {
    const review = input.stockReview
    if (!review) throw new ConflictError("Review the branch stock count and reservation report first.")
    // The exclusive organization lock serializes policy changes and new commitments.
    // Block concurrent creation of a previously absent level for this location.
    await tx.$queryRaw`SELECT id FROM locations WHERE id=${input.locationId} AND "organizationId"=${input.organizationId} FOR UPDATE`
    const report = await reviewStockQualificationInTx(tx, { ...input, countSessionId: review.countSessionId })
    if (!report.ready || report.revision !== input.expectedRevision || report.qualificationHash !== review.qualificationHash)
      throw new ConflictError("Stock qualification changed or is blocked. Review a fresh report.")
    for (const line of report.proposals) {
      const inserted = await tx.$executeRaw`INSERT INTO inventory_stock_claims
        ("organizationId","sourceKind","sourceId","itemId","locationId",quantity,remaining)
        VALUES (${input.organizationId},'ORDER',${line.sourceId},${line.itemId},${input.locationId},
          ${line.quantity}::numeric,${line.remaining}::numeric) ON CONFLICT DO NOTHING`
      if (inserted !== 1) throw new ConflictError("Reservation owner changed during qualification.")
    }
    await tx.$executeRaw`INSERT INTO transformation_policies
      ("organizationId","locationId",capability,"moduleSlug",revision,mode,"actorId","decisionRef",
        "stockCountSessionId","qualificationHash","adoptedClaims")
      VALUES (${input.organizationId},${input.locationId},'stock_claims','inventory',${revision},'OPEN',
        ${input.actorId},${input.decisionRef},${report.countSessionId},${report.qualificationHash},${report.proposals.length})`
    return { revision, mode: input.mode }
  }
  await tx.$executeRaw`
    INSERT INTO transformation_policies
      ("organizationId","locationId",capability,"moduleSlug",revision,mode,"actorId","decisionRef")
    VALUES (${input.organizationId},${input.locationId},${input.capability},${modules[input.capability]},
            ${revision},${input.mode},${input.actorId},${input.decisionRef})`
  return { revision, mode: input.mode }
}

export async function canDrainStockClaimsInTx(tx: Client, scope: TransformationScope) {
  if (scope.capability !== "stock_claims" || !await activeSite(tx, scope)) return false
  const mode = (await currentPolicy(tx, scope))?.mode
  return mode === "OPEN" || mode === "DRAIN"
}

// Recovery is exclusively for the already committed provider receipt checked by its worker.
export async function assertReceiptDrainInTx(tx: Client, actor: DeliveryActor & { locationId: string }) {
  const scope = { ...actor, capability: "external_commands" as const }
  const { permissions, siteScope } = await readDeliveryActorInTx(tx, actor)
  if (!hasRbacPermission(permissions, "*") || !await activeSite(tx, scope, siteScope?.managerId))
    throw new ForbiddenError("Recovery denied.")
  const policy = await currentPolicy(tx, scope)
  if (policy?.mode !== "DRAIN" || policy.actorId === actor.actorId)
    throw new ForbiddenError("Recovery denied.")
}
