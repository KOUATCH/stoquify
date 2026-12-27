import { requirePermission } from "@/lib/security/rbac"
import { db } from "@/prisma/db"
import { evaluateModuleAccessInTx } from "@/services/modules/module-entitlement.service"
import { readPurchaseOrderAPJourney } from "../purchase-order-ap-journey.service"

jest.mock("server-only", () => ({}))
jest.mock("@/lib/security/rbac", () => ({ requirePermission: jest.fn() }))
jest.mock("@/prisma/db", () => ({ db: { $transaction: jest.fn() } }))
jest.mock("@/services/modules/module-entitlement.service", () => ({ evaluateModuleAccessInTx: jest.fn() }))

const transaction = {
  purchaseOrder: { findFirst: jest.fn() },
  supplierInvoice: { findMany: jest.fn() },
  supplierPayment: { findMany: jest.fn() },
}
const actor = { userId: "actor", orgId: "tenant", permissions: ["purchases.orders.read", "purchasing.ap.invoice.view"] }

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(requirePermission).mockResolvedValue(actor as Awaited<ReturnType<typeof requirePermission>>)
  jest.mocked(db.$transaction).mockImplementation((work: unknown) => (work as (tx: typeof transaction) => never)(transaction))
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof evaluateModuleAccessInTx>>)
  transaction.purchaseOrder.findFirst.mockResolvedValue({ supplierId: "supplier-1" })
  transaction.supplierInvoice.findMany.mockResolvedValue([
    { id: "invoice-1", invoiceNumber: "INV-001", status: "DISPUTED", createdById: "other-maker", threeWayMatches: [{ id: "match-1" }], matchExceptions: [{ status: "OPEN", requestedById: "other-maker" }] },
  ])
  transaction.supplierPayment.findMany.mockResolvedValue([{ id: "payment-1", paymentNumber: "PAY-001", status: "APPROVED" }])
})

it("binds invoice and payment stage observations to the authorized order and its supplier", async () => {
  const result = await readPurchaseOrderAPJourney("order-1", actor)
  expect(requirePermission).toHaveBeenCalledWith("purchasing.ap.invoice.view", expect.objectContaining({ auditAllowed: false }))
  expect(transaction.purchaseOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: "order-1", organizationId: "tenant", deletedAt: null, supplier: { organizationId: "tenant" }, location: { organizationId: "tenant" } },
  }))
  const invoiceWhere = {
    organizationId: "tenant", supplierId: "supplier-1", deletedAt: null,
    OR: [{ purchaseOrderId: "order-1" }, { lines: { some: { purchaseOrderLine: { purchaseOrderId: "order-1" } } } }],
  }
  expect(transaction.supplierInvoice.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: invoiceWhere, take: 9,
    select: expect.objectContaining({ matchExceptions: expect.objectContaining({ where: { organizationId: "tenant", status: { in: ["OPEN", "APPROVED"] }, expiresAt: { gt: expect.any(Date) } } }) }),
  }))
  expect(transaction.supplierPayment.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId: "tenant", supplierId: "supplier-1", deletedAt: null, allocations: { some: { organizationId: "tenant", supplierInvoice: invoiceWhere } } },
    take: 9,
  }))
  expect(result?.invoices).toEqual([{ id: "invoice-1", number: "INV-001", status: "DISPUTED", mismatch: true, reviewRequested: true, reviewApproved: false, canRequestReview: false, canReview: true }])
  expect(result?.payments).toEqual([{ id: "payment-1", number: "PAY-001", status: "APPROVED" }])
})

it.each([
  { activeStatus: "OPEN", expected: { reviewRequested: true, reviewApproved: false, canRequestReview: false, canReview: false } },
  { activeStatus: "APPROVED", expected: { reviewRequested: false, reviewApproved: true, canRequestReview: false, canReview: false } },
  { activeStatus: null, expected: { reviewRequested: false, reviewApproved: false, canRequestReview: true, canReview: false } },
])("offers the invoice maker only an available next step with active status $activeStatus", async ({ activeStatus, expected }) => {
  transaction.supplierInvoice.findMany.mockResolvedValue([{
    id: "invoice-1", invoiceNumber: "INV-001", status: "DISPUTED", createdById: actor.userId,
    threeWayMatches: [{ id: "match-1" }], matchExceptions: activeStatus ? [{ status: activeStatus, requestedById: actor.userId }] : [],
  }])
  const result = await readPurchaseOrderAPJourney("order-1", actor)
  expect(result?.invoices[0]).toMatchObject({ status: "DISPUTED", mismatch: true, ...expected })
})

it("does not read order records after an identity or order-permission mismatch", async () => {
  await expect(readPurchaseOrderAPJourney("order-1", { ...actor, orgId: "other" })).resolves.toBeNull()
  jest.mocked(requirePermission).mockResolvedValue({ ...actor, permissions: ["purchasing.ap.invoice.view"] } as Awaited<ReturnType<typeof requirePermission>>)
  await expect(readPurchaseOrderAPJourney("order-1", actor)).resolves.toBeNull()
  expect(db.$transaction).not.toHaveBeenCalled()
})

it("enforces the purchasing module before reading AP stage records", async () => {
  jest.mocked(evaluateModuleAccessInTx).mockResolvedValue({ allowed: false } as Awaited<ReturnType<typeof evaluateModuleAccessInTx>>)
  await expect(readPurchaseOrderAPJourney("order-1", actor)).resolves.toBeNull()
  expect(evaluateModuleAccessInTx).toHaveBeenCalledWith(transaction, expect.objectContaining({ organizationId: "tenant", moduleSlug: "purchasing", mode: "enforce" }))
  expect(transaction.purchaseOrder.findFirst).not.toHaveBeenCalled()
})

it("does not fall back to unrelated supplier data when the order is missing in scope", async () => {
  transaction.purchaseOrder.findFirst.mockResolvedValue(null)
  await expect(readPurchaseOrderAPJourney("unavailable", actor)).resolves.toBeNull()
  expect(transaction.supplierInvoice.findMany).not.toHaveBeenCalled()
  expect(transaction.supplierPayment.findMany).not.toHaveBeenCalled()
})
