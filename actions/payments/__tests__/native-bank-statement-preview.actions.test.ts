import { createHash } from "node:crypto"
import { requirePermission } from "@/lib/security/rbac"
import { previewNativeBankStatementAction } from "@/actions/payments/native-bank-statement-preview.actions"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { statementPreviewMaxBytes, statementPreviewSample } from "@/services/payments/native-bank-statement-preview-contracts"

jest.mock("server-only", () => ({}))
jest.mock("@/lib/security/auth-session", () => ({ requireFreshAuth: jest.fn() }))
jest.mock("@/lib/security/rbac", () => ({
  requirePermission: jest.fn(),
  assertCanUseOrganization: jest.fn(),
  RbacError: class RbacError extends Error {
    constructor(message: string, public code: string, public status: number) { super(message) }
  },
  isRbacError: (error: unknown) => error instanceof Error && error.constructor.name === "RbacError",
}))
jest.mock("@/services/modules/module-entitlement.service", () => ({ observeModuleAccess: jest.fn() }))

const permission = jest.mocked(requirePermission)
const access = jest.mocked(observeModuleAccess)

function statementFile(contents: string) {
  const input = new FormData()
  input.append("statement", new Blob([contents], { type: "text/csv" }), "statement.csv")
  return input
}

beforeEach(() => {
  jest.resetAllMocks()
  permission.mockResolvedValue({ orgId: "tenant", userId: "reader", permissions: ["payments.reconciliation.read"] } as Awaited<ReturnType<typeof requirePermission>>)
  access.mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof observeModuleAccess>>)
})

it("checks current Finance access and previews the exact source bytes", async () => {
  const content = "\uFEFF" + statementPreviewSample.replaceAll("\n", "\r\n")
  const response = await previewNativeBankStatementAction(statementFile(content))
  expect(permission).toHaveBeenCalledWith("payments.reconciliation.read", { resource: "NativeBankStatementPreview", auditAllowed: false })
  expect(access).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "tenant", moduleSlug: "payment_reconciliation", accessIntent: "read", mode: "enforce" }))
  expect(response).toMatchObject({ success: true, data: { kind: "ready", statement: {
    sourceSha256: createHash("sha256").update(content).digest("hex"), totals: { count: 4, closing: "135.00" },
  } } })
})

it("previews the built-in example and reports invalid source rows without leaking their contents", async () => {
  const example = new FormData()
  example.set("sample", "true")
  expect(await previewNativeBankStatementAction(example)).toMatchObject({ success: true, data: { kind: "ready", statement: { totals: { count: 4 } } } })
  const invalid = await previewNativeBankStatementAction(statementFile(statementPreviewSample.replace("FIX-3", "invalid-reference")))
  expect(invalid).toMatchObject({ success: true, data: { kind: "invalid_statement", sourceRow: 4 } })
  expect(JSON.stringify(invalid)).not.toContain("invalid-reference")
})

it("rejects missing or oversized files and denies previews while the module is locked", async () => {
  expect(await previewNativeBankStatementAction(new FormData())).toMatchObject({ success: true, data: { kind: "file_required" } })
  expect(await previewNativeBankStatementAction(statementFile("x".repeat(statementPreviewMaxBytes + 1))))
    .toMatchObject({ success: true, data: { kind: "file_too_large" } })
  access.mockResolvedValue({ allowed: false } as Awaited<ReturnType<typeof observeModuleAccess>>)
  expect(await previewNativeBankStatementAction(statementFile(statementPreviewSample))).toMatchObject({ success: false, data: null })
})
