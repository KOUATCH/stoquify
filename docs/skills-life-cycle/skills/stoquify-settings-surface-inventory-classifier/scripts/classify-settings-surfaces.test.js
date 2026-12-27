const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = global.test || require("node:test")

const { classifyInventory, renderMarkdown } = require("./classify-settings-surfaces")

function write(root, relativePath, source) {
  const target = path.join(root, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, source, "utf8")
}

function inventoryRecord(file, overrides = {}) {
  return {
    file,
    surfaceType: "action",
    moduleSlug: null,
    permission: null,
    guard: "none",
    observeOrEnforce: "report-only",
    classification: "unmapped, missing permission, enforcement candidate",
    ...overrides,
  }
}

test("classifies public identity, helpers, shims, canonical RBAC, legacy auth, and unresolved actions", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stoquify-settings-classifier-"))
  write(root, "actions/users/createInvitedUser.ts", `"use server"; acceptInvitationWorkflow(data)`)
  write(root, "actions/roles/role-utils.ts", `export const displayRoleName = (role) => role.nameEn`)
  write(root, "actions/roles/createRole.ts", `"use server"; requireFreshAuth(300); const ctx = requirePermission("roles.create"); resolveActionOrganization(input.orgId); observeModuleAccess({ moduleSlug: "settings" })`)
  write(root, "actions/brands/getOrgBrands.ts", `"use server"
import { getOrgBrands } from "./getBrandsAction"
export { getOrgBrands }
export default getOrgBrands`)
  write(root, "actions/units/deleteUnit.ts", `"use server"; const user = await getAuthenticatedUser(); user.organizationId`)
  write(root, "actions/storage/photo-upload-actions.ts", `"use server"; export async function uploadPhoto() { return null }`)
  write(root, "actions/modules/module-control.actions.ts", `"use server"; const action = protect<unknown, Data>({ permission: "MANAGE_SYSTEM_SETTINGS" }, async (_input, ctx) => { observeModuleAccess({ moduleSlug: "settings", organizationId: ctx.orgId }) })`)

  const report = classifyInventory(root, {
    summary: { generatedAt: "2026-07-11T00:00:00.000Z" },
    records: [
      inventoryRecord("actions/users/createInvitedUser.ts"),
      inventoryRecord("actions/roles/role-utils.ts"),
      inventoryRecord("actions/roles/createRole.ts", { moduleSlug: "settings", permission: "roles.create", guard: "requirePermission" }),
      inventoryRecord("actions/brands/getOrgBrands.ts"),
      inventoryRecord("actions/units/deleteUnit.ts"),
      inventoryRecord("actions/storage/photo-upload-actions.ts"),
      inventoryRecord("actions/modules/module-control.actions.ts", { moduleSlug: "settings", permission: "MANAGE_SYSTEM_SETTINGS", guard: "protect" }),
    ],
  })

  const byFile = new Map(report.records.map((record) => [record.file, record]))
  assert.equal(byFile.get("actions/users/createInvitedUser.ts").status, "allowed-public")
  assert.equal(byFile.get("actions/users/createInvitedUser.ts").authorizationBoundary, "token-bound-invitation")
  assert.equal(byFile.get("actions/roles/role-utils.ts").status, "helper")
  assert.equal(byFile.get("actions/roles/createRole.ts").status, "protected")
  assert.equal(byFile.get("actions/brands/getOrgBrands.ts").status, "delegated")
  assert.equal(byFile.get("actions/units/deleteUnit.ts").authorizationBoundary, "legacy-manual-auth")
  assert.ok(byFile.get("actions/units/deleteUnit.ts").findings.includes("canonical-permission-not-enforced"))
  assert.equal(byFile.get("actions/storage/photo-upload-actions.ts").status, "review-required")
  assert.ok(byFile.get("actions/storage/photo-upload-actions.ts").findings.includes("executable-action-without-approved-auth-boundary"))
  assert.equal(byFile.get("actions/modules/module-control.actions.ts").status, "protected")
  assert.ok(byFile.get("actions/modules/module-control.actions.ts").guardMarkers.includes("protect("))
  assert.match(renderMarkdown(report), /Active Findings/)
})

const project = path.resolve(__dirname, "../../../../..")
const moduleAction = "actions/modules/module-composition.actions.ts"
const roleAction = "actions/roles/getRoleEditor.ts"
const photoAction = "actions/storage/photo-upload-actions.ts"
const profileAction = "actions/users/self-profile.actions.ts"
const passwordAction = "actions/users/updateUserPassword.ts"
const resendAction = "actions/users/resendVerificationCode.ts"
const photoGuard = "services/media/picture-authorization.ts"
const sessionGuard = "lib/security/auth-session.ts"
const identityService = "services/users/user-identity.service.ts"
const reviewed = [
  inventoryRecord(moduleAction, { moduleSlug: "settings", permission: "MANAGE_SYSTEM_SETTINGS" }),
  inventoryRecord(roleAction, { moduleSlug: "settings" }),
  inventoryRecord(passwordAction, { moduleSlug: "settings" }),
  inventoryRecord(photoAction),
  inventoryRecord(profileAction),
  inventoryRecord(resendAction),
]

test("recognizes the reviewed action exports and delegated guards in the application", () => {
  const report = classifyInventory(project, { records: reviewed })
  const records = new Map(report.records.map((record) => [record.file, record]))
  assert.equal(report.summary.activeFindingCount, 0)
  assert.equal(records.get(moduleAction).moduleObserve, "present")
  assert.equal(records.get(moduleAction).freshAuth, "present")
  assert.equal(records.get(roleAction).verifiedPermission, "roles.update|roles.create")
  assert.equal(records.get(photoAction).verifiedPermission, "inventory.items.create|inventory.items.update")
  assert.equal(records.get(profileAction).authorizationBoundary, "authenticated-self-service")
  assert.equal(records.get(passwordAction).status, "protected-mixed")
  assert.equal(records.get(resendAction).authorizationBoundary, "public-verification-resend")
})

const regressions = [
  [roleAction, roleAction, 'try {', 'return null; try {'],
  [roleAction, roleAction, '@/services/modules/module-entitlement.service', './unverified'],
  [passwordAction, passwordAction, 'if (assurance.status !== "verified")', 'if (false)'],
  [passwordAction, passwordAction, '@/services/security/step-up-auth.service', './unverified'],
  [resendAction, resendAction, '@/lib/security/public-request-context', './unverified'],
  [moduleAction, moduleAction, 'moduleSlug: "settings"', 'moduleSlug: "sales"'],
  [moduleAction, moduleAction, 'accessIntent: "write"', 'accessIntent: "read"'],
  [moduleAction, moduleAction, 'writeOptions, async (input, ctx) => saveModuleCompositionDraft', 'readOptions, async (input, ctx) => saveModuleCompositionDraft'],
  [roleAction, roleAction, 'id ? "roles.update" : "roles.create"', 'id ? "roles.create" : "roles.update"'],
  [roleAction, roleAction, 'await requirePermission(', 'await unchecked('],
  [photoAction, photoAction, 'await requireInventoryPhotoWrite(', 'await unsafeGuard('],
  [photoAction, photoAction, 'deleteUnattachedPicture(photoUrl, ctx.orgId', 'deleteUnattachedPicture(photoUrl, organizationId'],
  [photoAction, photoGuard, 'await assertCanUseOrganization(ctx, organizationId)', '// await assertCanUseOrganization(ctx, organizationId)'],
  [photoAction, photoGuard, 'if (!access.allowed)', 'if (false)'],
  [profileAction, profileAction, 'updateSelfProfile(await scope(), input)', 'updateSelfProfile(input, input)'],
  [profileAction, profileAction, 'actorId: verified.ctx.userId', 'actorId: input.userId'],
  [profileAction, sessionGuard, 'await requireRbacContext()', 'await unchecked()'],
  [passwordAction, passwordAction, 'await requireFreshAuth(300)', 'await requireSession()'],
  [passwordAction, passwordAction, 'permissionContext.orgId !== initial.claims.tenantId', 'false'],
  [passwordAction, passwordAction, 'return await completePasswordResetWorkflow(', 'return await unchecked('],
  [resendAction, resendAction, 'await getPublicIdentityRequestContext()', 'null'],
  [resendAction, resendAction, 'status: 200, error: null', 'status: 404, error: null'],
  [resendAction, identityService, 'if (!abuseDecision.allowed) return genericResponse', 'if (false) return genericResponse'],
  [resendAction, identityService, 'where: pendingIdentity,', 'where: { id },'],
]

for (const [action, target, before, after] of regressions) {
  test("requires review when " + target + " loses " + before, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "stoquify-settings-classifier-"))
    try {
      for (const file of new Set([action, target, sessionGuard, photoGuard, identityService])) {
        const source = fs.readFileSync(path.join(project, file), "utf8")
        if (file === target) {
          const offset = file === identityService ? source.indexOf("export async function requestEmailVerificationCodeWorkflow") : 0
          const at = source.indexOf(before, offset)
          assert.ok(at >= 0)
          write(root, file, source.slice(0, at) + after + source.slice(at + before.length))
        } else {
          write(root, file, source)
        }
      }
      const [record] = classifyInventory(root, { records: reviewed.filter((item) => item.file === action) }).records
      assert.equal(record.status, "review-required")
      assert.ok(record.findings.includes("reviewed-authorization-evidence-missing"))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
