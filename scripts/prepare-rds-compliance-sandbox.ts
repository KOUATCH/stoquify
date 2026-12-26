import { readFile } from "node:fs/promises"
import path from "node:path"
import { Prisma } from "@prisma/client"
import { hasRbacPermission } from "../lib/security/rbac-permissions"
import { db } from "../prisma/db"
import { configureCountryAdapterPilotSchema } from "../services/compliance/country-adapter-pilot.schemas"
import { configureCountryAdapterPilot } from "../services/compliance/country-adapter-pilot.service"
import { evaluateModuleAccessInTx } from "../services/modules/module-entitlement.service"
import { observeModulePreparationInTx } from "../services/modules/module-lifecycle-readiness.service"
import {
  CAMEROON_COUNTRY_CODE,
  CAMEROON_DGI_E_SERVICES_CHANNEL,
  CAMEROON_DGI_SANDBOX_ADAPTER_CODE,
} from "../services/regulatory/country-packs/cameroon.constants"
import { isUsableAccount } from "../services/roles/role-custodian-policy"
import { stepUpSessionWithPassword } from "../services/security/step-up-auth.service"

const databaseName = "stoquify_replay_next_20260830"
const organizationId = "rds_org_001"
const superAdminId = "rds_org_001_user_001"
const permission = "compliance.adapter.manage"
const localApp = "http://127.0.0.1:3317"

const applicantInputSchema = configureCountryAdapterPilotSchema
  .pick({ credentialReference: true, credentialExpiresAt: true, officialSpec: true })
  .required({ credentialReference: true, officialSpec: true })

export function checkRdsComplianceSandboxApplicantInputs(input: unknown, now = new Date()) {
  const result = applicantInputSchema.safeParse(input)
  if (!result.success) return { valid: false, fields: [...new Set(result.error.issues.map(issue => issue.path.join(".")))] }
  return result.data.credentialExpiresAt && result.data.credentialExpiresAt <= now
    ? { valid: false, fields: ["credentialExpiresAt"] }
    : { valid: true, fields: [] }
}

type LocalSession = { sessionId: string; sessionToken: string }

function assertLocalTarget() {
  if ([process.env.NODE_ENV, process.env.AQSTOQFLOW_ENV, process.env.VERCEL_ENV].some(value => value?.toLowerCase() === "production")) {
    throw new Error("Production execution is refused")
  }
  const configured = process.env.DATABASE_URL?.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, key: string) => process.env[key] ?? "")
  const target = new URL(configured ?? "")
  if (!["postgres:", "postgresql:"].includes(target.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) || target.pathname !== `/${databaseName}`) {
    throw new Error("The exact local Wilkinson - Feeney 001 fixture database is required")
  }
}

async function readOperator(client: Pick<Prisma.TransactionClient, "user">) {
  const actor = await client.user.findFirst({
    where: { id: superAdminId, organizationId },
    select: {
      email: true, isActive: true, isVerified: true, emailVerified: true, isLocked: true, lockedUntil: true,
      roles: { where: { organizationId }, select: { code: true, permissions: true } },
    },
  })
  if (!actor || !isUsableAccount(actor, new Date()) || !actor.roles.some(role => role.code === "super_admin")) {
    throw new Error("The active local Super Admin is required")
  }
  return { email: actor.email, permissions: [...new Set(actor.roles.flatMap(role => role.permissions))] }
}

async function verifyOperator(tx: Prisma.TransactionClient, session: LocalSession) {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${superAdminId} AND "organizationId" = ${organizationId} FOR SHARE`
  await tx.$queryRaw`SELECT r.id FROM roles r JOIN "_UserRoles" m ON m."A" = r.id WHERE m."B" = ${superAdminId} AND r."organizationId" = ${organizationId} ORDER BY r.id FOR SHARE OF r, m`
  await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${session.sessionId} AND "userId" = ${superAdminId} FOR SHARE`
  const { permissions } = await readOperator(tx)
  if (!hasRbacPermission(permissions, permission)) throw new Error("Current compliance adapter permission is required")
  const now = new Date()
  const freshSession = await tx.session.findFirst({
    where: {
      id: session.sessionId, token: session.sessionToken, userId: superAdminId, expiresAt: { gt: now },
      assuranceOrganizationId: organizationId, assuranceMethod: "password", assuranceLevel: { gte: 1 },
      assuranceVerifiedAt: { gte: new Date(now.getTime() - 300_000), lte: now },
      OR: [{ assuranceLockedUntil: null }, { assuranceLockedUntil: { lte: now } }],
    },
    select: { id: true },
  })
  if (!freshSession) throw new Error("Use the normal password step-up to refresh the local Super Admin session")
  return permissions
}

async function checkDatabase(client: Pick<Prisma.TransactionClient, "$queryRaw" | "organization">) {
  const [target] = await client.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  if (target?.name !== databaseName) throw new Error("Connected database does not match the local fixture")
  const organization = await client.organization.findFirst({
    where: { id: organizationId, name: "Wilkinson - Feeney 001", onboardingSource: "comprehensive-seed-register-workflow", isActive: true, deletedAt: null },
    select: { id: true },
  })
  if (!organization) throw new Error("The expected local fixture organization is unavailable")
}

export async function createRdsPurchasingOperatorSession() {
  assertLocalTarget()
  await checkDatabase(db)
  const actor = await readOperator(db)
  const credentialFile = path.join(__dirname, "..", ".seed-artifacts", "seed-login-credentials.json")
  const credentials = JSON.parse(await readFile(credentialFile, "utf8")) as {
    credentials?: Array<{ email?: string; password?: string; organizationId?: string; role?: string }>
  }
  const matching = credentials.credentials?.filter(entry => entry.organizationId === organizationId &&
    entry.role?.trim().toLowerCase().replace(/[ -]+/g, "_") === "super_admin" &&
    entry.email?.toLowerCase() === actor.email?.toLowerCase() && entry.email?.endsWith("@stockflow.test"))
  if (matching?.length !== 1 || !matching[0].email || !matching[0].password) {
    throw new Error("The scoped local fixture sign-in is unavailable")
  }
  const { email, password } = matching[0]
  const response = await fetch(`${localApp}/api/auth/sign-in/email`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
    headers: { origin: localApp, "content-type": "application/json" },
    body: JSON.stringify({ email, password, rememberMe: false }),
  })
  if (!response.ok) throw new Error(`Local fixture sign-in failed with HTTP ${response.status}`)
  const identity = await response.json() as { token?: string; user?: { id?: string } }
  if (!identity.token || identity.user?.id !== superAdminId) throw new Error("Local fixture session identity does not match")
  const session = await db.session.findFirst({
    where: { token: identity.token, userId: superAdminId, expiresAt: { gt: new Date() } },
    select: { id: true, token: true },
  })
  if (!session) throw new Error("The signed-in session did not bind to the expected local database")
  const stepUp = await stepUpSessionWithPassword({
    organizationId, userId: superAdminId, sessionId: session.id, sessionToken: session.token, password,
  })
  if (stepUp.status !== "verified") throw new Error(`Local fixture password assurance failed (${stepUp.status})`)
  return {
    organizationId, actorId: superAdminId, sessionId: session.id, sessionToken: session.token, lastAuthAt: stepUp.verifiedAt,
    actorPermissions: actor.permissions,
  }
}

/** Create only the supported disconnected draft. Recognized credentials and independent review remain domain inputs. */
export async function prepareRdsComplianceSandbox(session: LocalSession | null, apply: boolean) {
  assertLocalTarget()
  return db.$transaction(async tx => {
    await checkDatabase(tx)

    const access = await evaluateModuleAccessInTx(tx, {
      organizationId, userId: apply ? superAdminId : undefined, moduleSlug: "compliance",
      surfaceType: "action", surface: "scripts/prepare-rds-compliance-sandbox.ts", accessIntent: "write", mode: "enforce",
    })
    if (!access.allowed) throw new Error("Current Compliance module write access is required")
    if (apply && !session) throw new Error("An authenticated local operator session is required")
    const permissions = apply && session ? await verifyOperator(tx, session) : (await readOperator(tx)).permissions

    const adapter = await tx.complianceAdapterConfig.findUnique({
      where: { organizationId_countryCode_authorityChannel_environment: {
        organizationId, countryCode: CAMEROON_COUNTRY_CODE,
        authorityChannel: CAMEROON_DGI_E_SERVICES_CHANNEL, environment: "SANDBOX",
      } },
      select: { id: true, adapterKey: true, status: true, reviewStatus: true },
    })
    if (adapter && adapter.adapterKey !== CAMEROON_DGI_SANDBOX_ADAPTER_CODE) {
      throw new Error("A conflicting adapter already occupies the canonical sandbox slot")
    }

    const result = adapter ?? (apply ? await configureCountryAdapterPilot({ organizationId, actorId: superAdminId }, tx) : null)
    let readiness = "COMPLIANCE_SETUP_REQUIRED"
    if (result) {
      const [observation] = await observeModulePreparationInTx(tx, {
        organizationId, modules: ["compliance"], stoppedModules: [], actorId: superAdminId,
        actorPermissions: permissions, setupInputs: { complianceAdapterId: result.id },
      })
      readiness = observation.code
    }
    return {
      organizationId,
      adapterId: result?.id ?? null,
      adapterStatus: result?.status ?? "NOT_CONFIGURED",
      change: adapter ? "reused" : apply ? "created_disconnected_draft" : "would_create_disconnected_draft",
      readiness,
    }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })
}

async function run() {
  const [mode, inputFile, ...extra] = process.argv.slice(2)
  if (mode === "--validate-inputs" && inputFile && !extra.length) {
    const result = checkRdsComplianceSandboxApplicantInputs(JSON.parse(await readFile(inputFile, "utf8")))
    console.log(JSON.stringify(result))
    if (!result.valid) process.exitCode = 1
    return
  }
  if (inputFile || (mode !== "--dry-run" && mode !== "--apply")) {
    throw new Error("Use --dry-run, --apply, or --validate-inputs <local JSON file>")
  }
  const apply = mode === "--apply"
  const session = apply ? await createRdsPurchasingOperatorSession() : null
  console.log(JSON.stringify(await prepareRdsComplianceSandbox(session, apply)))
}

if (require.main === module) {
  run()
    .catch(() => {
      console.error("Compliance sandbox preparation did not complete")
      process.exitCode = 1
    })
    .finally(() => db.$disconnect())
}
