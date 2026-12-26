import { db } from "@/prisma/db"
import type { Prisma } from "@prisma/client"
import { getCustomerAROpenItems } from "@/services/accounting/ar-open-item.service"
import { readVerifiedStatementResponseInTx } from "@/services/accounting/customer-statement-response.service"
import { ConflictError } from "@/services/_shared/action-errors"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readDeliveryActorInTx } from "@/services/order-to-cash/delivery-authority"
import { previewCollectionsBatchEligibility, readCollectionsBatchOptions } from "../collections-batch-preview.service"

jest.mock("server-only", () => ({}))
jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/accounting/ar-open-item.service", () => ({ getCustomerAROpenItems: jest.fn() }))
jest.mock("@/services/accounting/customer-statement-response.service", () => ({ readVerifiedStatementResponseInTx: jest.fn() }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))
jest.mock("@/services/order-to-cash/delivery-authority", () => ({ readDeliveryActorInTx: jest.fn() }))

const scope = { organizationId: "tenant-a", actorId: "staff", sessionId: "session", sessionToken: "test-token" }
const selection = { locationId: "site-a", currency: "XAF", customerIds: ["customer-a"] }
const actor = { permissions: ["finance.receivables.read", "finance.receivables.update", "accounting.exports.create"], siteScope: null } as unknown as Awaited<ReturnType<typeof readDeliveryActorInTx>>
const tx = {
  location: { findFirst: jest.fn(), findMany: jest.fn() }, organization: { findUniqueOrThrow: jest.fn() }, customer: { findMany: jest.fn() },
  customerLocation: { findMany: jest.fn() }, customerReceivableDocument: { count: jest.fn() },
  customerReceiptCredit: { findFirst: jest.fn() }, customerStatementRecipientAction: { findMany: jest.fn() },
}
const overdue = { status: "open", openAmount: "12.34", dueDate: "2026-10-01T12:00:00.000Z", referenceId: "invoice-1" }
const paid = { status: "settled", openAmount: "0.00", dueDate: "2026-10-01T12:00:00.000Z", referenceId: "invoice-2" }

beforeEach(() => {
  jest.resetAllMocks()
  jest.useFakeTimers().setSystemTime(new Date("2026-11-28T12:00:00.000Z"))
  jest.mocked(db.$transaction).mockImplementation(work => work(tx as unknown as Prisma.TransactionClient))
  jest.mocked(readDeliveryActorInTx).mockResolvedValue(actor)
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof evaluateModuleAccessInTx>>)
  tx.location.findFirst.mockResolvedValue({ id: "site-a", organization: { timezone: "Africa/Douala" } })
  tx.customer.findMany.mockResolvedValue([{ id: "customer-a" }])
  tx.customerLocation.findMany.mockResolvedValue([{ locationId: "site-a" }])
  tx.customerReceivableDocument.count.mockResolvedValue(2)
  tx.customerReceiptCredit.findFirst.mockResolvedValue(null)
  tx.customerStatementRecipientAction.findMany.mockResolvedValue([])
  jest.mocked(getCustomerAROpenItems).mockResolvedValue({ items: [overdue, paid] } as Awaited<ReturnType<typeof getCustomerAROpenItems>>)
})
afterEach(() => jest.useRealTimers())

it("previews only current overdue money and never infers live consent", async () => {
  const preview = await previewCollectionsBatchEligibility(selection, scope)
  expect(preview).toMatchObject({ organizationId: "tenant-a", actorId: "staff", businessDate: "2026-11-28", candidates: [{
    customerId: "customer-a", overdue: { invoiceCount: 1, amount: "12.34" }, holds: [], consentStatus: "UNVERIFIED", dispatchEligible: false,
  }] })
  expect(Object.keys(preview.candidates[0])).toEqual(["customerId", "overdue", "holds", "consentStatus", "dispatchEligible"])
  expect(getCustomerAROpenItems).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "tenant-a", customerId: "customer-a", maxDocuments: 100, includeAllocations: false }))
  expect(tx.customerReceivableDocument.count).toHaveBeenCalledWith({ where: {
    organizationId: "tenant-a", customerId: "customer-a", id: { in: ["invoice-1", "invoice-2"] }, currency: "XAF",
    sourceSalesOrder: { organizationId: "tenant-a", customerId: "customer-a", locationId: "site-a" },
  } })
})

it.each(["document", "customer-credit", "assignment"])("does not expose amounts when %s scope is unverified", async condition => {
  if (condition === "document") tx.customerReceivableDocument.count.mockResolvedValue(1)
  if (condition === "customer-credit") tx.customerReceiptCredit.findFirst.mockResolvedValue({ id: "unscoped-credit" })
  if (condition === "assignment") tx.customerLocation.findMany.mockResolvedValue([{ locationId: "site-a" }, { locationId: "site-b" }])
  await expect(previewCollectionsBatchEligibility(selection, scope)).resolves.toMatchObject({
    candidates: [{ overdue: null, holds: ["STATEMENT_SCOPE_UNVERIFIED"], dispatchEligible: false }],
  })
  expect(tx.customerStatementRecipientAction.findMany).not.toHaveBeenCalled()
})

it("holds verified active disputes and promises and keeps unverifiable responses in review", async () => {
  tx.customerStatementRecipientAction.findMany.mockResolvedValue(["disputed", "promised", "missing"].map(id => ({ id })))
  const response = (actionType: "DISPUTE" | "PROMISE_TO_PAY", promisedFor: string | null) => ({ actionType, promisedFor, current: { status: "OPEN" } }) as Awaited<ReturnType<typeof readVerifiedStatementResponseInTx>>
  jest.mocked(readVerifiedStatementResponseInTx)
    .mockResolvedValueOnce(response("DISPUTE", null))
    .mockResolvedValueOnce(response("PROMISE_TO_PAY", "2026-11-29T12:00:00.000Z"))
    .mockRejectedValueOnce(new ConflictError("The statement response changed."))
  await expect(previewCollectionsBatchEligibility(selection, scope)).resolves.toMatchObject({
    candidates: [{ holds: ["ACTIVE_DISPUTE", "ACTIVE_PROMISE", "RESPONSE_UNVERIFIED"], dispatchEligible: false }],
  })
})

it("denies site-only roles before any customer lookups", async () => {
  jest.mocked(readDeliveryActorInTx).mockResolvedValue({ ...actor, siteScope: { managerId: scope.actorId, isActive: true, deletedAt: null } })
  await expect(previewCollectionsBatchEligibility(selection, scope)).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(tx.customer.findMany).not.toHaveBeenCalled()
  expect(getCustomerAROpenItems).not.toHaveBeenCalled()
})

it("rejects an unavailable or foreign customer without a receivable query", async () => {
  tx.customer.findMany.mockResolvedValue([])
  await expect(previewCollectionsBatchEligibility(selection, scope)).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(getCustomerAROpenItems).not.toHaveBeenCalled()
})

it("reads active sites and the organization currency after applying the batch permissions", async () => {
  tx.location.findMany.mockResolvedValue([{ id: "site-a", name: "Site A" }])
  tx.organization.findUniqueOrThrow.mockResolvedValue({ currency: "XAF" })
  await expect(readCollectionsBatchOptions(undefined, scope)).resolves.toEqual({
    kind: "sites", organizationId: "tenant-a", actorId: "staff", currency: "XAF", sites: [{ id: "site-a", name: "Site A" }], truncated: false,
  })
  expect(tx.location.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: "tenant-a", isActive: true, deletedAt: null } }))
})

it("limits customer selection to names and codes assigned exclusively to the verified site", async () => {
  tx.customer.findMany.mockResolvedValue(Array.from({ length: 31 }, (_, index) => ({ id: String(index), name: "Client", code: null })))
  const options = await readCollectionsBatchOptions({ locationId: "site-a", search: "client" }, scope)
  expect(options).toMatchObject({ kind: "customers", organizationId: "tenant-a", actorId: "staff", locationId: "site-a", truncated: true })
  expect(options.kind === "customers" && options.customers).toHaveLength(30)
  expect(tx.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId: "tenant-a", deletedAt: null, locationAssignments: {
      some: { organizationId: "tenant-a", locationId: "site-a" }, every: { organizationId: "tenant-a", locationId: "site-a" },
    }, OR: [{ name: { contains: "client", mode: "insensitive" } }, { code: { contains: "client", mode: "insensitive" } }] },
    select: { id: true, name: true, code: true }, take: 31,
  }))
})

it("rejects a foreign or inactive option site before loading any customer names", async () => {
  tx.location.findFirst.mockResolvedValue(null)
  await expect(readCollectionsBatchOptions({ locationId: "site-b", search: "client" }, scope)).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(tx.customer.findMany).not.toHaveBeenCalled()
})
