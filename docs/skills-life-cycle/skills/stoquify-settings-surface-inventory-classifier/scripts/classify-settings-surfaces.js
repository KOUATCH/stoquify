const fs = require("fs")
const path = require("path")
const ts = require("typescript")

const SETTINGS_ACTION_PREFIXES = [
  "actions/users/",
  "actions/roles/",
  "actions/organization/",
  "actions/locations/",
  "actions/taxRate/",
  "actions/brands/",
  "actions/categories/",
  "actions/units/",
  "actions/storage/",
]

const IDENTITY_BOUNDARIES = {
  "actions/users/createUser.ts": {
    authorizationBoundary: "public-registration",
    expectedEvidence: ["createOrganizationOwner"],
    status: "allowed-public",
    permissionDisposition: "reviewed-public-exception",
    moduleDisposition: "identity-outside-module-entitlement",
    recommendedAction: "Preserve public registration; assess abuse resistance separately.",
  },
  "actions/users/createInvitedUser.ts": {
    authorizationBoundary: "token-bound-invitation",
    expectedEvidence: ["acceptInvitationWorkflow"],
    status: "allowed-public",
    permissionDisposition: "reviewed-token-exception",
    moduleDisposition: "identity-outside-module-entitlement",
    recommendedAction: "Preserve invitation-token redemption and single-use expiry checks.",
  },
  "actions/users/sendResetLink.ts": {
    authorizationBoundary: "public-reset-request",
    expectedEvidence: ["requestPasswordResetLinkWorkflow", "genericResponse"],
    status: "allowed-public",
    permissionDisposition: "reviewed-public-exception",
    moduleDisposition: "identity-outside-module-entitlement",
    recommendedAction: "Preserve enumeration-resistant responses; assess rate limiting separately.",
  },
  "actions/users/verifyOtp.ts": {
    authorizationBoundary: "otp-bound-verification",
    expectedEvidence: ["verifyEmailOtpWorkflow"],
    status: "allowed-public",
    permissionDisposition: "reviewed-token-exception",
    moduleDisposition: "identity-outside-module-entitlement",
    recommendedAction: "Preserve OTP verification and expiry checks in the identity service.",
  },
  "actions/users/resendVerificationCode.ts": {
    authorizationBoundary: "public-verification-resend",
    expectedEvidence: ["requestEmailVerificationCodeWorkflow", "getPublicIdentityRequestContext"],
    status: "allowed-public",
    permissionDisposition: "reviewed-public-exception",
    moduleDisposition: "identity-outside-module-entitlement",
    recommendedAction: "Preserve generic responses, server request context and abuse limits for pending accounts.",
  },
  "actions/users/updateUserPassword.ts": {
    authorizationBoundary: "mixed-protected-and-token-bound",
    expectedEvidence: [
      "requireSession",
      "requirePermission",
      "requireFreshAuth",
      "changeUserPasswordWorkflow",
      "completePasswordResetWorkflow",
    ],
    status: "protected-mixed",
    permissionDisposition: "required-and-present",
    moduleDisposition: "settings-protected-plus-identity-token",
    recommendedAction: "Keep protected password changes separate from token-bound reset completion.",
  },
}

const FRESH_AUTH_EXPECTED = new Set([
  "actions/users/deleteUser.ts",
  "actions/users/sendInvite.ts",
  "actions/users/updateUserPassword.ts",
  "actions/roles/createRole.ts",
  "actions/roles/updateRole.ts",
  "actions/organization/organization-settings-actions.ts",
])

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    repo: process.cwd(),
    inventory: "what-next/module-surface-inventory.json",
    jsonOut: "what-next/settings-surface-classification.json",
    markdownOut: "what-next/settings-surface-classification.md",
  }

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === "--repo") options.repo = argv[++index]
    else if (value === "--inventory") options.inventory = argv[++index]
    else if (value === "--json-out") options.jsonOut = argv[++index]
    else if (value === "--md-out") options.markdownOut = argv[++index]
    else if (value === "--help") options.help = true
    else throw new Error(`Unknown argument: ${value}`)
  }

  return options
}

function resolveFromRepo(repo, target) {
  return path.isAbsolute(target) ? target : path.join(repo, target)
}

function readJson(target) {
  return JSON.parse(fs.readFileSync(target, "utf8"))
}

function hasUseServer(source) {
  return /^\s*["']use server["'];?/m.test(source)
}

function isPureReExport(source) {
  const remaining = source
    .replace(/^\s*["']use server["'];?\s*/gm, "")
    .replace(/export\s+\*\s+from\s+["'][^"']+["'];?\s*/g, "")
    .replace(/export\s+\{[\s\S]*?\}\s+from\s+["'][^"']+["'];?\s*/g, "")
    .replace(/\/\/.*$/gm, "")
    .trim()
  return remaining.length === 0 && /export\s+(?:\*|\{)/.test(source)
}

function isDelegatingShim(source) {
  const remaining = source
    .replace(/^\s*["']use server["'];?\s*/gm, "")
    .replace(/import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?\s*/g, "")
    .replace(/export\s+\{[^}]+\};?\s*/g, "")
    .replace(/export\s+default\s+[A-Za-z_$][\w$]*;?\s*/g, "")
    .replace(/\/\/.*$/gm, "")
    .trim()
  return remaining.length === 0 && /\bimport\b/.test(source) && /\bexport\b/.test(source)
}

function markerList(source, markers) {
  return markers.filter((marker) => source.includes(marker))
}

function hasProtectCall(source) {
  return source.includes("protect(") || source.includes("protect<")
}

function countBy(records, field) {
  return records.reduce((counts, record) => {
    const key = record[field] || "unknown"
    counts[key] = (counts[key] || 0) + 1
    return counts
  }, {})
}

function isSettingsCandidate(record) {
  if (record.surfaceType !== "action") return false
  if (record.moduleSlug === "settings") return true
  return SETTINGS_ACTION_PREFIXES.some((prefix) => record.file.startsWith(prefix))
}

// Recognize these delegated guards only on the reviewed exports, with their
// implementations present. An import, comment or a guard on a sibling is insufficient.
function inspectSource(source) {
  const file = ts.createSourceFile("surface.ts", source, ts.ScriptTarget.Latest, true)
  const statements = file.parseDiagnostics.length ? [] : file.statements
  const compact = (node) => node.getText().replace(/\s+/g, "").replace(/,([})])/g, "$1").replace(/;$/, "")
  const publicExports = statements.filter((node) =>
    ts.isExportDeclaration(node) || ts.isExportAssignment(node) ||
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  )
  const fn = (name) => statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name)
  const body = (name) => fn(name)?.body?.statements || []
  const action = (name) => {
    const statements = body(name)
    const offset = name === "updateUserPassword" ? 2 : 0
    if (statements.length <= offset) return undefined
    if (offset && (compact(statements[0]) !== "letisSelfChange=false" ||
      compact(statements[1]) !== "letsignInHref:string|null=null")) return undefined
    const guard = statements[offset]
    return guard && ts.isTryStatement(guard) ? guard : undefined
  }
  const declarations = new Map()
  for (const node of statements) {
    if (!ts.isVariableStatement(node) || !(node.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const entry of node.declarationList.declarations) declarations.set(entry.name.getText(), entry.initializer)
  }
  return {
    only: (...names) => publicExports.length === names.length && names.every((name) => publicExports.includes(fn(name))),
    imports: (name, from) => statements.some((node) => {
      if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== from || node.importClause?.isTypeOnly) return false
      const bindings = node.importClause?.namedBindings
      return bindings && ts.isNamedImports(bindings) && bindings.elements.some((item) =>
        !item.isTypeOnly && !item.propertyName && item.name.text === name,
      )
    }),
    body: (name) => body(name).map(compact),
    guarded: (name) => action(name)?.tryBlock.statements.map(compact) || [],
    caught: (name) => action(name)?.catchClause?.block.statements.map(compact) || [],
    value: (name) => declarations.get(name) && compact(declarations.get(name)),
    protectedBy: (name, options) => {
      const call = declarations.get(name)
      return call && ts.isCallExpression(call) && call.expression.getText() === "protect" &&
        call.arguments[0]?.getText() === options && call.arguments.length === 2 &&
        ts.isArrowFunction(call.arguments[1]) && compact(call.arguments[1]).includes("(actor(ctx)")
    },
  }
}

function reviewedEvidence(repo, file, source) {
  const load = (relative) => {
    const target = resolveFromRepo(repo, relative)
    return inspectSource(fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "")
  }
  const sessionBacked = (action) => {
    const session = load("lib/security/auth-session.ts")
    const statements = session.body("requireSession")
    return action.imports("requireSession", "@/lib/security/auth-session") &&
      session.imports("requireRbacContext", "@/lib/security/rbac") &&
      statements.at(-3) === "constctx=awaitrequireRbacContext()" &&
      statements.at(-2)?.startsWith("if(ctx.userId!==parts.userId){thrownewRbacError(") &&
      statements.at(-1) === "return{raw,ctx,claims:buildClaims(ctx,parts,mirror)}"
  }

  if (file === "actions/roles/getRoleEditor.ts") {
    const action = inspectSource(source)
    const [guard, observe, read, ...rest] = action.guarded("getRoleEditor")
    if (!action.only("getRoleEditor") || !action.imports("requirePermission", "@/lib/security/rbac") ||
      !action.imports("observeModuleAccess", "@/services/modules/module-entitlement.service") ||
      !action.imports("getRoleEditorForOrganization", "@/services/roles/role-editor.service") ||
      guard !== 'constctx=awaitrequirePermission(id?"roles.update":"roles.create",{resource:"Role",resourceId:id})' ||
      !observe?.startsWith('awaitobserveModuleAccess({moduleSlug:"settings",organizationId:ctx.orgId,userId:ctx.userId,') ||
      read !== "return{success:trueasconst,data:awaitgetRoleEditorForOrganization(ctx,id),error:null}" || rest.length) return null
    return { permission: "roles.update|roles.create" }
  }

  if (file === "actions/storage/photo-upload-actions.ts") {
    const action = inspectSource(source)
    const delegated = load("services/media/picture-authorization.ts")
    const [permission, tenant, moduleAccess, deny, audit, result, ...rest] = delegated.body("requireInventoryPhotoWrite")
    if (!action.only("uploadPhoto", "deletePhoto") ||
      !action.imports("requireInventoryPhotoWrite", "@/services/media/picture-authorization") ||
      !delegated.imports("requireAnyPermission", "@/lib/security/rbac") ||
      !delegated.imports("assertCanUseOrganization", "@/lib/security/rbac") ||
      !delegated.imports("observeModuleAccess", "@/services/modules/module-entitlement.service") ||
      permission !== 'constctx=awaitrequireAnyPermission(["inventory.items.create","inventory.items.update"],{resource:"InventoryItemPhoto"})' ||
      tenant !== "awaitassertCanUseOrganization(ctx,organizationId)" ||
      moduleAccess !== 'constaccess=awaitobserveModuleAccess({moduleSlug:"inventory",organizationId:ctx.orgId,userId:ctx.userId,actorPermissions:ctx.permissions,surfaceType,surface,accessIntent:"write",mode:"enforce"})' ||
      deny !== "if(!access.allowed)thrownewForbiddenError()" || !audit?.startsWith("awaitauditRbacDecision(") ||
      result !== "returnctx" || rest.length) return null
    for (const [name, operation] of [
      ["uploadPhoto", "consturl=awaituploadItemPicture(file,ctx.orgId,ctx.userId)"],
      ["deletePhoto", "awaitdeleteUnattachedPicture(photoUrl,ctx.orgId,ctx.userId)"],
    ]) {
      const [input, guard, effect, reply, ...extra] = action.guarded(name)
      if (!input?.startsWith("if(!organizationId?.trim())return") ||
        guard !== 'constctx=awaitrequireInventoryPhotoWrite(organizationId.trim(),"' + file + '#' + name + '")' ||
        effect !== operation || !reply?.startsWith("return{success:true") || extra.length) return null
    }
    return { marker: "requireInventoryPhotoWrite(", permission: "inventory.items.create|inventory.items.update", moduleObserve: true }
  }

  if (file === "actions/users/self-profile.actions.ts") {
    const action = inspectSource(source)
    const scope = action.body("scope")
    if (!action.only("getSelfProfileAction", "updateSelfProfileAction") || !sessionBacked(action) ||
      !action.imports("getSelfProfile", "@/services/users/self-profile.service") ||
      !action.imports("updateSelfProfile", "@/services/users/self-profile.service") ||
      scope.length !== 2 || scope[0] !== "constverified=awaitrequireSession()" ||
      scope[1] !== "return{actorId:verified.ctx.userId,organizationId:verified.ctx.orgId,sessionId:verified.claims.sessionId,sessionToken:verified.claims.sessionToken}" ||
      action.guarded("getSelfProfileAction").join() !== "return{success:trueasconst,data:awaitgetSelfProfile(awaitscope())}" ||
      action.guarded("updateSelfProfileAction").join() !== "return{success:trueasconst,data:awaitupdateSelfProfile(awaitscope(),input)}") return null
    return { marker: "requireSession(", selfService: true }
  }

  if (file === "actions/users/updateUserPassword.ts") {
    const action = inspectSource(source)
    const body = action.guarded("updateUserPassword")
    const session = body.indexOf("constinitial=awaitrequireSession()")
    if (!action.only("updateUserPassword", "resetUserPassword") || !sessionBacked(action) ||
      !action.imports("requireFreshAuth", "@/lib/security/auth-session") ||
      !action.imports("requirePermission", "@/lib/security/rbac") ||
      !action.imports("stepUpSessionWithPassword", "@/services/security/step-up-auth.service") ||
      !action.imports("observeModuleAccess", "@/services/modules/module-entitlement.service") ||
      !action.imports("getPublicIdentityRequestContext", "@/lib/security/public-request-context") ||
      !action.imports("changeUserPasswordWorkflow", "@/services/users/user-identity.service") ||
      !action.imports("completePasswordResetWorkflow", "@/services/users/user-identity.service") ||
      session !== 3 || body[session + 1] !== "isSelfChange=parsed.data.targetUserId===initial.claims.userId" ||
      !body[session + 2]?.startsWith('constpermissionContext=awaitrequirePermission(isSelfChange?"profile.password.update":"users.password.reset",') ||
      !body[session + 3]?.startsWith("if(permissionContext.userId!==initial.claims.userId||permissionContext.orgId!==initial.claims.tenantId)return{status:401,") ||
      !body[session + 4]?.startsWith("if(isSelfChange){constassurance=awaitstepUpSessionWithPassword(") ||
      !body[session + 4].includes('if(assurance.status!=="verified")return{status:') ||
      body[session + 5] !== "constverified=awaitrequireFreshAuth(300)" || body[session + 6] !== "constctx=verified.ctx" ||
      !body[session + 7]?.startsWith("if(ctx.userId!==initial.claims.userId||ctx.orgId!==initial.claims.tenantId)return{status:401,") ||
      !body[session + 8]?.startsWith('awaitobserveModuleAccess({moduleSlug:"settings",organizationId:ctx.orgId,userId:ctx.userId,') ||
      !body[session + 9]?.startsWith("constresult=awaitchangeUserPasswordWorkflow({actor:ctx.user,actorPermissions:ctx.permissions,") ||
      action.guarded("resetUserPassword").join() !== "returnawaitcompletePasswordResetWorkflow(email,token,newPassword,awaitgetPublicIdentityRequestContext())") return null
    return { marker: "requireSession(" }
  }

  if (file === "actions/users/resendVerificationCode.ts") {
    const action = inspectSource(source)
    const service = load("services/users/user-identity.service.ts")
    const identity = service.body("requestEmailVerificationCodeWorkflow")
    if (!service.imports("enforcePublicIdentityAbuseLimits", "@/services/security/public-identity-abuse.service")) return null
    const limit = identity.indexOf('constabuseDecision=awaitenforcePublicIdentityAbuseLimits({operation:"email_otp_resend",subject:id,requestContext})')
    if (!action.only("resendVerificationCode") ||
      !action.imports("requestEmailVerificationCodeWorkflow", "@/services/users/user-identity.service") ||
      !action.imports("getPublicIdentityRequestContext", "@/lib/security/public-request-context") ||
      action.guarded("resendVerificationCode").join() !== "returnawaitrequestEmailVerificationCodeWorkflow(userId,email,awaitgetPublicIdentityRequestContext())" ||
      action.caught("resendVerificationCode").at(-1) !== "return{status:200,error:null,data:null}" ||
      identity[0] !== "constgenericResponse={status:200,error:null,data:null}" ||
      limit < 0 || identity[limit + 1] !== "if(!abuseDecision.allowed)returngenericResponse" ||
      identity[limit + 2] !== 'constpendingIdentity={id,email:{equals:normalizedEmail,mode:"insensitive"asconst},isVerified:false,emailVerified:false,isActive:true,organization:{isActive:true,deletedAt:null}}' ||
      !identity[limit + 3]?.startsWith("constuser=awaitdb.user.findFirst({where:pendingIdentity,") ||
      identity[limit + 4] !== "if(!user)returngenericResponse" ||
      !identity.at(-2)?.startsWith("awaitsendVerificationEmail({email:user.email,") ||
      identity.at(-1) !== "returngenericResponse") return null
    return {}
  }

  if (file === "actions/modules/module-composition.actions.ts") {
    const action = inspectSource(source)
    const readers = { getModuleCompositionAction: "read", getModuleCompositionHistoryAction: "history", previewModuleCompositionAction: "preview" }
    const writers = { saveModuleCompositionDraftAction: "save", reopenModuleCompositionAction: "restore", applyModuleCompositionAction: "commit", resumeModuleCompositionAction: "resume" }
    if (!action.imports("protect", "@/services/_shared/protect") || !action.only(...Object.keys(readers), ...Object.keys(writers)) ||
      action.value("actor") !== "(ctx:ProtectedActionContext)=>({organizationId:ctx.orgId,actorId:ctx.userId,actorPermissions:ctx.permissions})" ||
      action.value("readOptions") !== '{permission:"MANAGE_SYSTEM_SETTINGS",auditResource:"ModuleComposition",auditAllowed:true,tenantGuard:"handler-derived",module:{moduleSlug:"settings",surfaceType:"action",surface:"actions/modules/module-composition.actions.ts",accessIntent:"read",mode:"observe"}}asconst' ||
      action.value("writeOptions") !== '{...readOptions,module:{...readOptions.module,accessIntent:"write"},freshAuth:{maxAgeSeconds:600}}asconst') return null
    for (const [name, handler] of Object.entries({ ...readers, ...writers })) {
      if (action.body(name).join() !== "return" + handler + "(input)" ||
        !action.protectedBy(handler, name in writers ? "writeOptions" : "readOptions")) return null
    }
    return { moduleObserve: true, freshAuth: true }
  }
  return {}
}

function classifyRecord(repo, inventoryRecord) {
  const sourcePath = resolveFromRepo(repo, inventoryRecord.file)
  const sourceExists = fs.existsSync(sourcePath)
  const source = sourceExists ? fs.readFileSync(sourcePath, "utf8") : ""
  const findings = []
  const guardMarkers = markerList(source, [
    "requirePermission(",
    "requireAnyPermission(",
    "requireAllPermissions(",
    "requireRbacContext(",
    "checkPermission(",
  ])
  if (hasProtectCall(source)) guardMarkers.push("protect(")
  const tenantMarkers = markerList(source, [
    "assertCanUseOrganization(",
    "resolveActionOrganization(",
    "requireMatchingOrganization(",
    "ctx.orgId",
    "actor.organizationId",
    "user.organizationId",
    "session.user.organizationId",
  ])
  const legacyAuthMarkers = markerList(source, [
    "getAuthenticatedUser(",
    "getSession(",
  ])
  const evidence = reviewedEvidence(repo, inventoryRecord.file, source)
  if (evidence?.marker) guardMarkers.push(evidence.marker)
  const permission = inventoryRecord.permission || evidence?.permission
  const moduleObserve = evidence?.moduleObserve ?? source.includes("observeModuleAccess(")
  const freshAuth = evidence?.freshAuth ?? source.includes("requireFreshAuth(")
  const registeredBoundary = IDENTITY_BOUNDARIES[inventoryRecord.file]

  const record = {
    file: inventoryRecord.file,
    sourceExists,
    sourceInventory: {
      moduleSlug: inventoryRecord.moduleSlug || null,
      permission: inventoryRecord.permission || null,
      guard: inventoryRecord.guard || "none",
      classification: inventoryRecord.classification || "",
      observeOrEnforce: inventoryRecord.observeOrEnforce || "report-only",
    },
    executionBoundary: "server-action",
    authorizationBoundary: "unresolved-executable",
    status: "review-required",
    permissionDisposition: "unresolved",
    moduleDisposition: inventoryRecord.moduleSlug || "unmapped",
    guardMarkers,
    ...(evidence?.permission ? { verifiedPermission: evidence.permission } : {}),
    tenantMarkers,
    freshAuth: freshAuth ? "present" : "not-detected",
    moduleObserve: moduleObserve ? "present" : "not-detected",
    findings,
    recommendedAction: "Identify and enforce the correct trusted authorization boundary.",
  }

  if (!sourceExists) {
    findings.push("source-file-missing")
    return record
  }

  if (evidence === null) findings.push("reviewed-authorization-evidence-missing")
  if (evidence === null && !hasUseServer(source)) return record

  if (isPureReExport(source) || isDelegatingShim(source)) {
    if (evidence === null) return record
    record.executionBoundary = "delegated-re-export"
    record.authorizationBoundary = "delegated-re-export"
    record.status = "delegated"
    record.permissionDisposition = "inherited-from-delegate"
    record.moduleDisposition = "inherited-from-delegate"
    record.freshAuth = "inherited-from-delegate"
    record.moduleObserve = "inherited-from-delegate"
    record.recommendedAction = "Inspect and classify the delegated implementation instead of this shim."
    return record
  }

  if (!hasUseServer(source)) {
    record.executionBoundary = "helper-module"
    record.authorizationBoundary = "helper-module"
    record.status = "helper"
    record.permissionDisposition = "not-applicable"
    record.moduleDisposition = "not-an-executable-surface"
    record.freshAuth = "not-applicable"
    record.moduleObserve = "not-applicable"
    record.recommendedAction = "Exclude this file from executable action permission findings."
    return record
  }

  if (registeredBoundary) {
    Object.assign(record, {
      authorizationBoundary: registeredBoundary.authorizationBoundary,
      status: registeredBoundary.status,
      permissionDisposition: registeredBoundary.permissionDisposition,
      moduleDisposition: registeredBoundary.moduleDisposition,
      recommendedAction: registeredBoundary.recommendedAction,
    })

    const missingEvidence = registeredBoundary.expectedEvidence.filter((item) => !source.includes(item))
    if (missingEvidence.length > 0) {
      findings.push(...missingEvidence.map((item) => `registered-boundary-evidence-missing:${item}`))
      record.status = "review-required"
    }
  } else if (legacyAuthMarkers.length > 0) {
    const hasManualPermissionEvidence = source.includes("PERMISSIONS.") || source.includes("user.permissions")
    record.authorizationBoundary = "legacy-manual-auth"
    record.status = "review-required"
    record.permissionDisposition = hasManualPermissionEvidence ? "legacy-manual-permission" : "legacy-authentication-only"
    record.moduleDisposition = moduleObserve ? "module-observed" : inventoryRecord.moduleSlug || "module-not-detected"
    record.recommendedAction = "Migrate the legacy session boundary to requirePermission, trusted tenant context, and module observation."
    findings.push("legacy-auth-boundary-requires-canonical-rbac")
    if (!hasManualPermissionEvidence) findings.push("canonical-permission-not-enforced")
    if (!moduleObserve) findings.push("module-observe-not-detected")
  } else if (!evidence?.selfService && guardMarkers.some((marker) => marker !== "requireRbacContext(")) {
    record.authorizationBoundary = "rbac-protected"
    record.status = "protected"
    record.permissionDisposition = permission ? "required-and-present" : "permission-not-extracted"
    record.moduleDisposition = moduleObserve ? "module-observed" : inventoryRecord.moduleSlug || "module-not-detected"
    record.recommendedAction = "Retain the trusted RBAC boundary and verify tenant and module evidence."
    if (!permission) findings.push("canonical-permission-not-extracted")
  } else if (evidence?.selfService || guardMarkers.includes("requireRbacContext(")) {
    record.authorizationBoundary = "authenticated-self-service"
    record.status = "protected"
    record.permissionDisposition = "authenticated-context"
    record.moduleDisposition = moduleObserve ? "module-observed" : inventoryRecord.moduleSlug || "module-not-detected"
    record.recommendedAction = "Verify that every target remains limited to the authenticated actor."
  } else {
    findings.push("executable-action-without-approved-auth-boundary")
  }

  if (FRESH_AUTH_EXPECTED.has(inventoryRecord.file) && !freshAuth) {
    findings.push("expected-fresh-auth-not-detected")
  }

  if (["rbac-protected", "authenticated-self-service", "mixed-protected-and-token-bound"].includes(record.authorizationBoundary)) {
    if (tenantMarkers.length === 0) findings.push("trusted-tenant-evidence-not-detected")
    if (!moduleObserve && inventoryRecord.moduleSlug === "settings") findings.push("settings-module-observe-not-detected")
  }

  if (findings.length > 0) record.status = "review-required"
  return record
}

function classifyInventory(repo, inventory) {
  if (!inventory || !Array.isArray(inventory.records)) {
    throw new Error("Inventory JSON must contain a records array")
  }

  const records = inventory.records
    .filter(isSettingsCandidate)
    .map((record) => classifyRecord(repo, record))
    .sort((left, right) => left.file.localeCompare(right.file))

  return {
    summary: {
      generatedAt: new Date().toISOString(),
      mode: "report-only",
      sourceInventoryGeneratedAt: inventory.summary?.generatedAt || null,
      recordCount: records.length,
      activeFindingCount: records.filter((record) => record.status === "review-required").length,
      byStatus: countBy(records, "status"),
      byExecutionBoundary: countBy(records, "executionBoundary"),
      byAuthorizationBoundary: countBy(records, "authorizationBoundary"),
    },
    records,
  }
}

function renderMarkdown(report) {
  const active = report.records.filter((record) => record.status === "review-required")
  const exceptions = report.records.filter((record) => record.status === "allowed-public")
  const helpers = report.records.filter((record) => ["helper", "delegated"].includes(record.status))
  const lines = [
    "# Stoquify Settings Surface Classification",
    "",
    "Report-only evidence. This artifact does not enable module entitlement enforcement or modify business actions.",
    "",
    "## Summary",
    "",
    `- Generated at: ${report.summary.generatedAt}`,
    `- Source inventory generated at: ${report.summary.sourceInventoryGeneratedAt || "unknown"}`,
    `- Classified records: ${report.summary.recordCount}`,
    `- Active review findings: ${report.summary.activeFindingCount}`,
    ...Object.entries(report.summary.byStatus).sort().map(([key, value]) => `- Status ${key}: ${value}`),
    "",
    "## Reviewed Public And Token Boundaries",
    "",
    "| File | Authorization boundary | Disposition |",
    "|---|---|---|",
    ...exceptions.map((record) => `| ${record.file} | ${record.authorizationBoundary} | ${record.recommendedAction} |`),
    "",
    "## Non-Executable Helpers",
    "",
    "| File | Execution boundary | Disposition |",
    "|---|---|---|",
    ...helpers.map((record) => `| ${record.file} | ${record.executionBoundary} | ${record.recommendedAction} |`),
    "",
    "## Active Findings",
    "",
    "| File | Authorization boundary | Findings | Recommended action |",
    "|---|---|---|---|",
    ...active.map((record) => `| ${record.file} | ${record.authorizationBoundary} | ${record.findings.join("; ")} | ${record.recommendedAction} |`),
    "",
    "## Complete Classification",
    "",
    "| File | Execution | Authorization | Status | Permission | Module | Fresh auth | Tenant evidence | Module observe |",
    "|---|---|---|---|---|---|---|---|---|",
    ...report.records.map((record) => `| ${record.file} | ${record.executionBoundary} | ${record.authorizationBoundary} | ${record.status} | ${record.permissionDisposition} | ${record.moduleDisposition} | ${record.freshAuth} | ${record.tenantMarkers.join("; ") || "not-detected"} | ${record.moduleObserve} |`),
    "",
  ]
  return `${lines.join("\n")}\n`
}

function writeReport(repo, options, report) {
  const jsonTarget = resolveFromRepo(repo, options.jsonOut)
  const markdownTarget = resolveFromRepo(repo, options.markdownOut)
  fs.mkdirSync(path.dirname(jsonTarget), { recursive: true })
  fs.mkdirSync(path.dirname(markdownTarget), { recursive: true })
  fs.writeFileSync(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  fs.writeFileSync(markdownTarget, renderMarkdown(report), "utf8")
  return { jsonTarget, markdownTarget }
}

function usage() {
  return "Usage: node classify-settings-surfaces.js [--repo <path>] [--inventory <path>] [--json-out <path>] [--md-out <path>]"
}

if (require.main === module) {
  try {
    const options = parseArgs()
    if (options.help) {
      console.log(usage())
      process.exit(0)
    }
    const repo = path.resolve(options.repo)
    const inventory = readJson(resolveFromRepo(repo, options.inventory))
    const report = classifyInventory(repo, inventory)
    const outputs = writeReport(repo, options, report)
    console.log(`Classified ${report.summary.recordCount} settings surfaces; ${report.summary.activeFindingCount} require review.`)
    console.log(`JSON: ${outputs.jsonTarget}`)
    console.log(`Markdown: ${outputs.markdownTarget}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

module.exports = {
  classifyInventory,
  classifyRecord,
  isDelegatingShim,
  isSettingsCandidate,
  parseArgs,
  renderMarkdown,
}

