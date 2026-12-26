const { createHash } = require("node:crypto")
const fs = require("fs")
const path = require("path")
const { writeGeneratedReportFile } = require("./generated-report-writer")

const DEFAULT_JSON_OUT = "what-next/api-route-guard-inventory.json"
const DEFAULT_MARKDOWN_OUT = "what-next/api-route-guard-inventory.md"
const VALID_MODES = new Set(["report", "warn", "fail"])

function parseArgs(argv = process.argv) {
  const args = { mode: "report", out: DEFAULT_MARKDOWN_OUT, jsonOut: DEFAULT_JSON_OUT }
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--mode") args.mode = argv[++index] || "report"
    else if (arg === "--out") args.out = argv[++index] || DEFAULT_MARKDOWN_OUT
    else if (arg === "--json-out") args.jsonOut = argv[++index] || DEFAULT_JSON_OUT
    else if (arg === "--root") args.root = argv[++index]
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!VALID_MODES.has(args.mode)) {
    throw new Error(`Unsupported mode: ${args.mode}`)
  }
  return args
}

function walk(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === ".git") continue
      walk(absolute, predicate, results)
      continue
    }
    if (predicate(absolute)) results.push(absolute)
  }
  return results
}

function toRepoPath(root, absolutePath) {
  return path.relative(root, absolutePath).replace(/\\/g, "/")
}

function extractMethods(source) {
  const methods = Array.from(source.matchAll(/export\s+(?:const|async\s+function|function)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)).map((match) => match[1])
  return methods.length ? Array.from(new Set(methods)) : ["handler"]
}

function isReceiptServiceEvidence(file) {
  return file.endsWith("services/pos/receipt.service.ts")
}

function isUploadCoreEvidence(file) {
  return file.endsWith("/api/uploadthing/core.ts")
}

function surfaceKindFor(file) {
  if (isReceiptServiceEvidence(file) || isUploadCoreEvidence(file)) return "guard_evidence"
  return "api_route"
}

function evidenceTargetFor(file) {
  if (isReceiptServiceEvidence(file)) return "app/api/receipts/[receiptId]/route.ts"
  if (isUploadCoreEvidence(file)) return "app/api/uploadthing/route.ts"
  return null
}

function methodsFor(file, source) {
  return surfaceKindFor(file) === "api_route" ? extractMethods(source) : []
}

function quotedValues(value) {
  return Array.from(value.matchAll(/["']([^"']+)["']/g)).map((match) => match[1])
}

function extractPermission(source) {
  const anyPermissionStart = source.indexOf("requireAnyAppPermission(")
  if (anyPermissionStart >= 0) {
    const anyPermissionEnd = source.indexOf("]", anyPermissionStart)
    if (anyPermissionEnd > anyPermissionStart) {
      const permissions = quotedValues(source.slice(anyPermissionStart, anyPermissionEnd + 1))
      if (permissions.length) return permissions.join(" | ")
    }
  }

  for (const callName of ["requireAppPermission(", "requirePermission(", "hasAppPermission("]) {
    const callStart = source.indexOf(callName)
    if (callStart < 0) continue
    const callEnd = source.indexOf(")", callStart)
    if (callEnd < 0) continue
    const permissions = quotedValues(source.slice(callStart, callEnd + 1))
    if (permissions.length) return permissions[0]
  }

  const configStart = source.indexOf("permission:")
  if (configStart >= 0) {
    const permissions = quotedValues(source.slice(configStart, configStart + 200))
    if (permissions.length) return permissions[0]
  }
  return null
}

function detectGuard(source) {
  if (source.includes("requireApiSessionForCurrentOrg")) return "requireApiSessionForCurrentOrg"
  if (source.includes("requireApiSessionForOrg")) return "requireApiSessionForOrg"
  if (source.includes("requireUploadAuth")) return "requireUploadAuth"
  if (source.includes("assertPublicReceiptAccessToken")) return "assertPublicReceiptAccessToken"
  if (source.includes("requireActivePublicReceiptToken")) return "requireActivePublicReceiptToken"
  if (source.includes("verifyPublicReceiptAccessToken")) return "verifyPublicReceiptAccessToken"
  if (source.includes("requireRbacContext")) return "requireRbacContext"
  if (source.includes("getOptionalRbacContext")) return "getOptionalRbacContext"
  if (source.includes("requireSession")) return "requireSession"
  if (source.includes("toNextJsHandler(auth)")) return "better-auth-handler"
  if (source.includes("auth.handler")) return "better-auth-handler"
  return "none"
}

function extractObjectStringOption(source, key) {
  const match = source.match(new RegExp(`${key}:\\s*["']([^"']+)["']`))
  return match ? match[1] : null
}

function extractObjectBooleanOption(source, key) {
  const match = source.match(new RegExp(`${key}:\\s*(true|false)`))
  return match ? match[1] === "true" : null
}

function detectModuleAccess(source) {
  const hasApiModuleAccess = source.includes("requireApiModuleAccess")
  const hasModuleObserve = source.includes("observeModuleAccess")

  if (!hasApiModuleAccess && !hasModuleObserve) {
    return {
      status: "none",
      moduleSlug: null,
      surfaceType: null,
      accessIntent: null,
      mode: null,
      audit: null,
    }
  }

  const mode = extractObjectStringOption(source, "mode") ?? (hasApiModuleAccess ? "enforce" : "observe")
  return {
    status: mode === "enforce" || hasApiModuleAccess ? "enforced" : "observed",
    moduleSlug: extractObjectStringOption(source, "moduleSlug"),
    surfaceType: extractObjectStringOption(source, "surfaceType"),
    accessIntent: extractObjectStringOption(source, "accessIntent") ?? "read",
    mode,
    audit: extractObjectBooleanOption(source, "audit"),
  }
}

// Only the reviewed route and delegated implementation together substantiate a decision.
// Pin normalized text so adding a method or changing a guard requires a fresh review.
const reviewedRoutes = new Map([
  ["app/api/customer-statements/[statementId]/actions/route.ts", [
    "public-statement-action", "recipient token", "resolveCustomerStatementAccessInTx",
    ["services/accounting/customer-statement-recipient-action.service.ts", "services/accounting/customer-statement-access.service.ts", "services/accounting/customer-statement-token.ts"],
    "Recipient may submit a response only on the bound statement.",
    "2e4e1452f3dd3b503963bba31f969650ba8b0f554cc32c762976aec6b8ef7e6f",
  ]],
  ["app/api/customer-statements/[statementId]/route.ts", [
    "public-statement", "recipient token", "verifyCustomerStatementAccessToken",
    ["services/accounting/customer-statement-access.service.ts", "services/accounting/customer-statement-token.ts"],
    "Expiring recipient access to a statement snapshot.",
    "505480b7ab936e965dfc7dfaace3f72c0e0f810b2cb670c23c991243809464b7",
  ]],
  ["app/api/hris/documents/route.ts", [
    "tenant-scoped", "payroll", "requireDocumentActor",
    ["services/hris/employee-document.http.ts", "services/hris/employee-document.authorization.ts", "services/hris/employee-document.service.ts"],
    "Fresh tenant actor, HR permissions and enforced payroll access.",
    "62adac1b3b9a2b289cc07291bf4fc9fa17e11ec17f2b41ff63e5c3ef6796cf8b",
  ]],
  ["app/api/hris/my-documents/route.ts", [
    "tenant-scoped", "payroll", "requireDocumentActor",
    ["services/hris/employee-document.http.ts", "services/hris/employee-document.authorization.ts", "services/hris/employee-document.service.ts"],
    "Payroll enforcement plus own-only document scope.",
    "6af6a8c7d9c23a550827fa823fa4acf24f240e4d868f4006f849e9240f40b4d3",
  ]],
  ["app/api/internal/agents/reconcile-abandoned/route.ts", [
    "internal-reconciler", "service credential", "isAuthorizedAgentReconciler",
    ["services/agents/agent-reconciler-auth.service.ts", "services/agents/agent-reconciler-invocation.service.ts"],
    "Authenticated internal maintenance, outside tenant product access.",
    "136a981a488953885f0ce1d77993cedf1ecd70bef350f79b2c8fb13dfdde480e",
  ]],
  ["app/api/me/profile/route.ts", [
    "session-self", "session", "requireSession",
    ["services/users/self-profile-http.service.ts", "services/users/self-profile.service.ts"],
    "Profile is scoped to the signed-in actor.",
    "7eb6a2263dcadcc8680ad8412bdbebad7477eba2069c5873d28ca283e226c4d4",
  ]],
  ["app/api/media/[id]/route.ts", [
    "tenant-scoped", "inventory|pos", "requireApiModuleAccess",
    ["lib/security/server-authz.ts", "services/media/picture.service.ts"],
    "Inventory permission selects inventory, otherwise POS permission and POS access are required.",
    "ef91a4061eccc47e71af61a63fac864da9d2bb718e36271f183f7c8a98a926d6",
  ]],
  ["app/api/media/upload/route.ts", [
    "authenticated-upload", "inventory", "requireInventoryPhotoWrite",
    ["services/media/picture-authorization.ts", "services/media/picture.service.ts"],
    "Tenant membership, item create or update permission and enforced inventory access.",
    "875ffa61dddaec99760945e8ff8ef7267d001e4e5bfcd6c0da7688d0760d323f",
  ]],
  ["app/api/purchasing/invoice-captures/[id]/document/route.ts", [
    "tenant-scoped", "purchasing", "downloadSupplierInvoicePdf",
    ["services/purchasing/invoice-capture-intake.ts", "services/purchasing/invoice-preparation-authority.ts", "services/purchasing/invoice-ledger-recovery-authority.ts"],
    "Scoped maker or posting authority rechecked around document read.",
    "ba4c126d542c348aa9ee8b1ed034c1836cb7074fd7d81e7eacd1fb39a0c14b9e",
  ]],
  ["app/api/purchasing/invoice-captures/route.ts", [
    "tenant-scoped", "purchasing", "authorizeInvoiceCaptureUpload",
    ["services/purchasing/invoice-capture-intake.ts", "services/purchasing/invoice-preparation-authority.ts"],
    "Current invoice preparation authority and tenant-bound session.",
    "cff4c567d8c28cb2228db2c42594940490e2800706a6dee2f39e7c437199e5f6",
  ]],
  ["app/api/quote-response/route.ts", [
    "public-quote-response", "buyer grant", "verifiedSessionInTx",
    ["services/order-to-cash/trade-quote-response.service.ts", "services/order-to-cash/trade-buyer-session.service.ts"],
    "Invitation and proof exchange or buyer session and view binding.",
    "9faf6015293e9517016a774dfab133b46bfa6a6924ba24d46d396a18e5ef24ab",
  ]],
  ["app/api/referrals/[referralCode]/route.ts", [
    "public-referral", "referral code", "recordReferralClick",
    ["services/referrals/referral-attribution.service.ts"],
    "Public attribution redirect with invite validation for accountant referrals.",
    "4ecae0dee86d54b8fd2b31c9f2f9f6e641311c806856e515b7ca1807c84194f3",
  ]],
  ["app/api/supplier-po-envelopes/[envelopeId]/proposals/route.ts", [
    "public-supplier-proposal", "supplier token", "resolveSupplierPoAccessInTx",
    ["services/purchase-order/supplier-po-acknowledgement.service.ts", "services/purchase-order/supplier-po-access-token.ts"],
    "Bound supplier response without buyer approval authority.",
    "20781cc954f4562bc42ed8ed710ff989f352baef0fa4c38bd336f663d73a3425",
  ]],
  ["app/api/supplier-po-envelopes/[envelopeId]/route.ts", [
    "public-supplier-envelope", "supplier token", "verifySupplierPoAccessToken",
    ["services/purchase-order/supplier-po-acknowledgement.service.ts", "services/purchase-order/supplier-po-access-token.ts"],
    "Supplier token scoped to the envelope.",
    "e70b2805627ac8c7012a5a846c50a9ae7151464dd26f2d02239f612b8cc9d491",
  ]],
])

function reviewedAccess(root, file, source) {
  const entry = reviewedRoutes.get(file)
  if (!entry) return null
  const [classification, scope, guard, files, reason, digest] = entry
  const sources = [source]
  for (const evidence of files) {
    const target = path.join(root, evidence)
    if (!fs.existsSync(target) || !fs.lstatSync(target).isFile()) return null
    sources.push(fs.readFileSync(target, "utf8"))
  }
  const text = sources.join("\0").replace(/\r\n/g, "\n")
  if (!text.includes(guard) || createHash("sha256").update(text).digest("hex") !== digest) return null
  const required = classification === "tenant-scoped" || classification === "authenticated-upload"
  const applicability = required ? "required" : classification.startsWith("public-")
    ? "not_applicable_public" : classification === "session-self" ? "not_applicable_session_claims" : "not_applicable_internal"
  return {
    classification, guard, files, orgSource: required ? "verified tenant context" : scope,
    expected: { applicability, expectedModuleSlug: required ? scope : null, reason },
    moduleAccess: required ? {
      status: "enforced", moduleSlug: scope, mode: "enforce", audit: null,
      accessIntent: extractMethods(source).map(method => method === "GET" ? "read" : "write").join("|"),
    } : null,
  }
}

function expectedModuleAccessFor(file) {
  if (file.includes("/api/v1/organisations/[id]/items/") || file.includes("/api/v1/organisations/[id]/briefItems/")) {
    return { applicability: "required", expectedModuleSlug: "inventory", reason: "Inventory item APIs expose inventory DTOs." }
  }
  if (isReceiptServiceEvidence(file)) {
    return { applicability: "not_applicable_public_service", expectedModuleSlug: null, reason: "Public receipt service is token-gated and redacted rather than module-entitled." }
  }
  if (file.endsWith("/api/auth/[...all]/route.ts") || file.includes("/api/security-txt/") || file.includes("/.well-known/security.txt/") || file.includes("/api/receipts/")) {
    return { applicability: "not_applicable_public", expectedModuleSlug: null, reason: "Intentional public/provider/tokenized route." }
  }
  if (file.includes("/api/me/permissions/") || file.endsWith("/api/auth/permissions/route.ts")) {
    return { applicability: "not_applicable_session_claims", expectedModuleSlug: null, reason: "Returns current RBAC/session claims, not domain module data." }
  }
  if (file.endsWith("/api/v1/organisations/route.ts")) {
    return { applicability: "required", expectedModuleSlug: "settings", reason: "Organization self-service data exposes tenant settings metadata." }
  }
  if (file.includes("/api/uploads/")) {
    return { applicability: "required", expectedModuleSlug: "dashboard", reason: "Tenant-uploaded assets are core dashboard workspace assets, not public content." }
  }
  if (file.endsWith("/api/uploadthing/core.ts")) {
    return { applicability: "required", expectedModuleSlug: "inventory", reason: "The active UploadThing endpoint writes inventory item media." }
  }
  if (file.endsWith("/api/uploadthing/route.ts")) {
    return { applicability: "delegated_uploadthing_core", expectedModuleSlug: null, reason: "UploadThing route delegates auth and module access to app/api/uploadthing/core.ts middleware." }
  }
  if (file.includes("/api/v1/organisations/")) {
    return { applicability: "review_required", expectedModuleSlug: "settings", reason: "Organization self-service data likely belongs to settings/administration." }
  }
  return { applicability: "review_required", expectedModuleSlug: null, reason: "No deterministic module mapping in report mode." }
}

function classifyRoute(file, source) {
  if (isReceiptServiceEvidence(file)) return "public-receipt-service-evidence"
  if (file.includes("/api/security-txt/") || file.includes("/.well-known/security.txt/")) return "public-intentional"
  if (file.endsWith("/api/auth/[...all]/route.ts")) return "public-auth-provider"
  if (file.includes("/api/receipts/")) return "public-receipt-lookup"
  if (source.includes("requireApiSessionForCurrentOrg")) return "tenant-scoped"
  if (source.includes("requireApiSessionForOrg")) return "tenant-scoped"
  if (source.includes("createRouteHandler") && file.includes("/api/uploadthing/route.ts")) return "delegated-upload-handler"
  if (source.includes("requireUploadAuth")) return "authenticated-upload"
  if (source.includes("requireRbacContext") || source.includes("getOptionalRbacContext") || source.includes("requireSession")) return "authenticated"
  return "unclassified"
}

function detectOrgSource(file, source) {
  if (isReceiptServiceEvidence(file)) return "token-bound receipt access"
  if (source.includes("params") && file.includes("organisations/[id]")) return "route params id"
  if (source.includes("requireApiSessionForCurrentOrg")) return "rbac ctx"
  if (source.includes("ctx.orgId")) return "rbac ctx"
  if (source.includes("organizationId")) return "source field"
  return "none"
}

function detectReturnedDataClass(file, source) {
  if (isReceiptServiceEvidence(file)) return "public receipt service payload"
  if (file.includes("receipts")) return "public receipt payload"
  if (file.includes("briefItems")) return "brief inventory item DTO"
  if (file.includes("items")) return "inventory item DTO"
  if (file.includes("uploads")) return "uploaded asset"
  if (file.includes("uploadthing")) return "upload handler"
  if (file.includes("security-txt") || file.includes("security.txt")) return "security contact policy"
  if (file.includes("auth")) return "auth provider response"
  if (file.includes("permissions")) return "permission claims"
  return source.includes("NextResponse.json") ? "json response" : "response"
}

function detectResponseEnvelope(source) {
  if (source.includes("jsonErrorEnvelopeResponse")) return "success envelope with safe error envelope"
  if (source.includes("jsonErrorResponse") || source.includes("jsonAuthzError")) return "safe route error body"
  if (source.includes("NextResponse.json")) return "NextResponse.json"
  if (source.includes("new Response")) return "Response"
  return "unknown"
}

function responseEnvelopeFor(file, source) {
  return surfaceKindFor(file) === "api_route" ? detectResponseEnvelope(source) : "not_api_response"
}

function detectIssues(file, source, now, moduleAccess, expectedModuleAccess, review) {
  const issues = []
  if (!review && reviewedRoutes.has(file)) issues.push("reviewed_guard_evidence_changed")
  if (!review && classifyRoute(file, source) === "unclassified") issues.push("unclassified_route_requires_review")
  if (expectedModuleAccess.applicability === "review_required") issues.push("module_applicability_requires_review")
  if ((file.includes("/items/route.ts") || file.includes("/briefItems/route.ts")) && !source.includes("inventory.items.read")) {
    issues.push("missing_permission_inventory_items_read")
  }
  if (expectedModuleAccess.applicability === "required") {
    if (moduleAccess.status !== "enforced") {
      issues.push(`missing_module_entitlement_${expectedModuleAccess.expectedModuleSlug}`)
    } else if (moduleAccess.moduleSlug !== expectedModuleAccess.expectedModuleSlug) {
      issues.push(`module_entitlement_slug_mismatch_expected_${expectedModuleAccess.expectedModuleSlug}`)
    }
  }
  if (file.includes("/api/receipts/") && !/receiptAccessToken|token|signature|expires|expiry/i.test(source)) {
    issues.push("receipt_lookup_id_based_no_signed_expiry_token")
  }
  if (isReceiptServiceEvidence(file)) {
    const hasPublicReceiptService = source.includes("getPublicSalesReceipt")
    const hasTokenGate = source.includes("assertPublicReceiptAccessToken") || source.includes("requireActivePublicReceiptToken") || source.includes("verifyPublicReceiptAccessToken")
    const hasPublicContactRedaction = /includeCustomerContact:\s*false/.test(source)
    if (hasPublicReceiptService && !hasTokenGate) {
      issues.push("receipt_service_missing_public_token_gate")
    }
    if (hasPublicReceiptService && !hasPublicContactRedaction) {
      issues.push("receipt_service_missing_public_contact_redaction")
    }
    if (/customerEmail:\s*sale\.customer\.email/.test(source)) {
      issues.push("receipt_service_contains_customer_contact_before_public_redaction")
    }
  }
  if (file.includes("security-txt") || file.includes("security.txt")) {
    const contact = source.match(/Contact:\s*([^\n`]+)/)
    if (contact && !/^(mailto|https):/i.test(contact[1].trim())) {
      issues.push("security_txt_contact_not_uri")
    }
    const expires = source.match(/Expires:\s*([^\n`]+)/)
    if (expires) {
      const expiresAt = new Date(expires[1].trim())
      if (!Number.isNaN(expiresAt.getTime()) && expiresAt < now) {
        issues.push("stale_security_txt_expires")
      }
    }
  }
  if (file.includes("uploads") && !/path traversal|\.\.|normalize|safe/i.test(source)) {
    issues.push("upload_path_traversal_evidence_needed")
  }
  if (file.includes("/api/uploads/") && !source.includes("getSupportedUploadContentType")) {
    issues.push("upload_mime_allowlist_evidence_needed")
  }
  if (isUploadCoreEvidence(file)) {
    if (!source.includes("inventory.items.create") || !source.includes("inventory.items.update")) {
      issues.push("upload_write_permission_inventory_item_create_or_update_required")
    }
    for (const unusedEndpoint of ["categoryImage", "blogImage", "fileUploads", "mailAttachments"]) {
      if (source.includes(unusedEndpoint)) {
        issues.push("unused_upload_endpoint_exposed_" + unusedEndpoint)
      }
    }
  }
  return issues
}

function negativeCasesFor(record) {
  if (record.classification === "tenant-scoped") {
    return ["unauthenticated", "cross-org", "missing permission", "safe error response"]
  }
  if (record.classification === "public-receipt-lookup") {
    return ["missing token", "blank token", "service token validation failure", "safe error envelope"]
  }
  if (record.classification === "public-receipt-service-evidence") {
    return ["raw receipt-id lookup", "bound-to-other-sale token", "expired/tampered token", "revoked registry row", "public contact redaction"]
  }
  if (record.classification === "authenticated-upload" || record.classification === "delegated-upload-handler") {
    return ["unauthenticated", "cross-org", "path traversal", "unsafe mime"]
  }
  if (record.classification.startsWith("public")) return ["intentional public access", "bounded response"]
  return ["unauthenticated", "safe error response"]
}

function routeRecord(root, absolutePath, now) {
  const file = toRepoPath(root, absolutePath)
  const source = fs.readFileSync(absolutePath, "utf8")
  const review = reviewedAccess(root, file, source)
  const moduleAccess = review?.moduleAccess ?? detectModuleAccess(source)
  const expectedModuleAccess = review?.expected ?? expectedModuleAccessFor(file)
  const record = {
    file,
    surfaceKind: surfaceKindFor(file),
    evidenceFor: evidenceTargetFor(file),
    methods: methodsFor(file, source),
    classification: review?.classification ?? classifyRoute(file, source),
    guardEvidence: review?.files ?? [],
    guard: review?.guard ?? detectGuard(source),
    orgSource: review?.orgSource ?? detectOrgSource(file, source),
    permission: extractPermission(source),
    moduleAccess: moduleAccess.status,
    moduleSlug: moduleAccess.moduleSlug,
    moduleAccessIntent: moduleAccess.accessIntent,
    moduleAccessMode: moduleAccess.mode,
    moduleAccessAudit: moduleAccess.audit,
    expectedModuleSlug: expectedModuleAccess.expectedModuleSlug,
    moduleApplicability: expectedModuleAccess.applicability,
    moduleApplicabilityReason: expectedModuleAccess.reason,
    returnedDataClass: detectReturnedDataClass(file, source),
    negativeCases: [],
    responseEnvelope: responseEnvelopeFor(file, source),
    issues: detectIssues(file, source, now, moduleAccess, expectedModuleAccess, review),
  }
  record.negativeCases = negativeCasesFor(record)
  return record
}

function gateStatusForIssueCount(issueCount) {
  return issueCount > 0 ? "blocked" : "ready"
}

function gateResultForReport(report, mode = "report") {
  const issueCount = report.summary.issueCount
  const status = gateStatusForIssueCount(issueCount)
  const exitCode = mode === "fail" && issueCount > 0 ? 1 : 0
  return {
    mode,
    status,
    exitCode,
    issueCount,
    message: issueCount > 0
      ? `API route guard inventory found ${issueCount} active issue(s).`
      : "API route guard inventory found no active issues.",
  }
}

function buildApiRouteGuardInventory(root = process.cwd(), options = {}) {
  const now = options.now ? new Date(options.now) : new Date()
  const routeRoot = path.join(root, "app/api")
  const routeFiles = walk(routeRoot, (file) => file.endsWith(`${path.sep}route.ts`))
  const wellKnownSecurityTxt = path.join(root, "app/.well-known/security.txt/route.ts")
  if (fs.existsSync(wellKnownSecurityTxt)) routeFiles.push(wellKnownSecurityTxt)
  const uploadCore = path.join(root, "app/api/uploadthing/core.ts")
  if (fs.existsSync(uploadCore)) routeFiles.push(uploadCore)
  const receiptService = path.join(root, "services/pos/receipt.service.ts")
  if (fs.existsSync(receiptService)) routeFiles.push(receiptService)

  const records = routeFiles
    .map((file) => routeRecord(root, file, now))
    .sort((a, b) => a.file.localeCompare(b.file))
  const summary = {
    generatedAt: new Date().toISOString(),
    mode: options.mode || "report",
    routeCount: records.filter((record) => record.surfaceKind === "api_route").length,
    supportEvidenceCount: records.filter((record) => record.surfaceKind !== "api_route").length,
    evidenceFileCount: records.length,
    bySurfaceKind: countBy(records, "surfaceKind"),
    byClassification: countBy(records, "classification"),
    byModuleAccess: countBy(records, "moduleAccess"),
    byModuleApplicability: countBy(records, "moduleApplicability"),
    issueCount: records.reduce((count, record) => count + record.issues.length, 0),
    issues: records.flatMap((record) => record.issues.map((issue) => ({ file: record.file, issue }))),
  }
  summary.status = gateStatusForIssueCount(summary.issueCount)

  return { summary, records }
}

function countBy(records, field) {
  return records.reduce((acc, record) => {
    const key = record[field] || "unknown"
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {})
}

function modeDescription(mode) {
  if (mode === "fail") return "Fail mode: this inventory exits non-zero when active guard issues are present."
  if (mode === "warn") return "Warn mode: this inventory reports active guard issues without blocking."
  return "Report mode: this inventory is read-only and does not enforce route behavior."
}

function renderMarkdown(report) {
  const lines = [
    "# API Route Guard Inventory",
    "",
    modeDescription(report.summary.mode),
    "",
    "## Summary",
    "",
    `- Generated at: ${report.summary.generatedAt}`,
    `- Status: ${report.summary.status}`,
    `- Mode: ${report.summary.mode}`,
    `- API routes inventoried: ${report.summary.routeCount}`,
    `- Supporting guard evidence files inventoried: ${report.summary.supportEvidenceCount}`,
    `- Evidence files inventoried: ${report.summary.evidenceFileCount}`,
    `- Surface kind: ${Object.entries(report.summary.bySurfaceKind).map(([key, count]) => `${key}=${count}`).join(", ")}`,
    `- Issues flagged: ${report.summary.issueCount}`,
    `- Module access: ${Object.entries(report.summary.byModuleAccess).map(([key, count]) => `${key}=${count}`).join(", ")}`,
    `- Module applicability: ${Object.entries(report.summary.byModuleApplicability).map(([key, count]) => `${key}=${count}`).join(", ")}`,
    "",
    "## Issues",
    "",
    ...(report.summary.issues.length ? report.summary.issues.map((item) => `- ${item.file}: ${item.issue}`) : ["- None"]),
    "",
    "## Routes And Evidence",
    "",
    "| File | Surface | Evidence For | Methods | Classification | Guard | Org Source | Permission | Module Access | Module | Expected Module | Module Applicability | Data Class | Response | Issues |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ]

  for (const record of report.records) {
    const methods = record.methods.length ? record.methods.join(", ") : "n/a"
    lines.push(`| ${record.file} | ${record.surfaceKind} | ${record.evidenceFor || ""} | ${methods} | ${record.classification} | ${record.guard} | ${record.orgSource} | ${record.permission || ""} | ${record.moduleAccess} | ${record.moduleSlug || ""} | ${record.expectedModuleSlug || ""} | ${record.moduleApplicability} | ${record.returnedDataClass} | ${record.responseEnvelope} | ${record.issues.join(", ")} |`)
  }

  return `${lines.join("\n")}\n`
}

function writeReport(root, args, report) {
  const jsonTarget = path.join(root, args.jsonOut)
  const markdownTarget = path.join(root, args.out)
  writeGeneratedReportFile(jsonTarget, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  writeGeneratedReportFile(markdownTarget, renderMarkdown(report), "utf8")
}

if (require.main === module) {
  const args = parseArgs(process.argv)
  const root = path.resolve(args.root || process.cwd())
  const report = buildApiRouteGuardInventory(root, { mode: args.mode })
  const gateResult = gateResultForReport(report, args.mode)
  writeReport(root, args, report)
  console.log(`API route guard inventory wrote ${report.summary.evidenceFileCount} records to ${args.jsonOut}`)
  console.log(gateResult.message)
  if (gateResult.exitCode !== 0) {
    for (const item of report.summary.issues) {
      console.error(`${item.file}: ${item.issue}`)
    }
    process.exitCode = gateResult.exitCode
  }
}

module.exports = {
  buildApiRouteGuardInventory,
  gateResultForReport,
  modeDescription,
  parseArgs,
  renderMarkdown,
  writeReport,
}
