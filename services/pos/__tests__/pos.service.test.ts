import { Prisma } from "@prisma/client"
import { posCartRevision } from "../cart-revision"

jest.mock("@/services/modules/module-admission.service", () => ({
  ...jest.requireActual("@/services/modules/module-admission.service"),
  assertModuleNewWorkInTx: jest.fn(),
  getModuleAdmissionInTx: jest.fn(),
}))

jest.mock("@/prisma/db", () => ({
  db: {
    $transaction: jest.fn(),
    pOSSession: { findFirst: jest.fn() },
    pOSStation: { findFirst: jest.fn() },
    salesOrder: { findFirst: jest.fn() },
    pOSCommitResult: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    auditLog: { create: jest.fn() },
  },
}))

jest.mock("@/services/accounting/postings/post-sale", () => ({
  postSale: jest.fn(),
}))

jest.mock("@/services/accounting/periods.service", () => ({
  getOpenPeriodForDate: jest.fn(),
}))

jest.mock("@/services/accounting/postings/post-payment", () => ({
  postPayment: jest.fn(),
}))

jest.mock("@/services/accounting/postings/post-refund", () => ({
  postRefund: jest.fn(),
}))

jest.mock("@/services/accounting/postings/post-void", () => ({
  postVoid: jest.fn(),
}))

jest.mock("@/services/accounting/customer-receivable-document.service", () => ({
  CUSTOMER_RECEIVABLE_REFERENCE_TYPE: "CUSTOMER_RECEIVABLE_DOCUMENT",
  ensurePostedCustomerReceivableDocumentInTx: jest.fn(),
}))

jest.mock("@/services/accounting/customer-receivable-lifecycle.service", () => ({
  voidCustomerReceivableDocumentInTx: jest.fn(),
}))

jest.mock("@/services/compliance/fiscal-document.service", () => ({
  createFiscalDocumentFromPostedSource: jest.fn(),
}))

jest.mock("@/services/pos/receipt.service", () => ({
  getPOSSaleCommitReceipt: jest.fn(),
  getSalesReceipt: jest.fn(),
  sendReceipt: jest.fn(),
}))

import { db } from "@/prisma/db"
import { assertModuleNewWorkInTx, ModuleNewWorkStoppedError } from "@/services/modules/module-admission.service"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import {
  ensurePostedCustomerReceivableDocumentInTx,
} from "@/services/accounting/customer-receivable-document.service"
import {
  voidCustomerReceivableDocumentInTx,
} from "@/services/accounting/customer-receivable-lifecycle.service"
import { postPayment } from "@/services/accounting/postings/post-payment"
import { postRefund } from "@/services/accounting/postings/post-refund"
import { postSale } from "@/services/accounting/postings/post-sale"
import { postVoid } from "@/services/accounting/postings/post-void"
import { createFiscalDocumentFromPostedSource } from "@/services/compliance/fiscal-document.service"
import { getPOSSaleCommitReceipt, sendReceipt } from "@/services/pos/receipt.service"
import { POS_CUSTOMER_LOCATION_MISMATCH } from "../pos-customer.service"
import { commitPOSSale, getPOSSaleReturnPreview, openPOSShift, refundPOSSale, voidPOSSale } from "../pos.service"

const mockDb = db as unknown as {
  $transaction: jest.Mock
  pOSSession: { findFirst: jest.Mock }
  pOSStation: { findFirst: jest.Mock }
  salesOrder: { findFirst: jest.Mock }
  pOSCommitResult: {
    findUnique: jest.Mock
    findFirst: jest.Mock
    updateMany: jest.Mock
  }
  auditLog: { create: jest.Mock }
}
const mockGetOpenPeriodForDate = getOpenPeriodForDate as jest.Mock
const mockEnsurePostedReceivable = ensurePostedCustomerReceivableDocumentInTx as jest.Mock
const mockVoidReceivable = voidCustomerReceivableDocumentInTx as jest.Mock
const mockPostSale = postSale as jest.Mock
const mockPostPayment = postPayment as jest.Mock
const mockPostRefund = postRefund as jest.Mock
const mockPostVoid = postVoid as jest.Mock
const mockCreateFiscalDocumentFromPostedSource = createFiscalDocumentFromPostedSource as jest.Mock
const mockGetSalesReceipt = getPOSSaleCommitReceipt as jest.Mock
const mockSendReceipt = sendReceipt as jest.Mock

function expectNoAuditAction(action: string) {
  expect(mockTx.auditLog.create).not.toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ action }),
    }),
  )
}

function expectNoBusinessEvent(eventType: string) {
  expect(mockTx.businessEvent.create).not.toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ eventType }),
    }),
  )
}

const mockTx = {
  $queryRaw: jest.fn(),
  organizationAccountingSettings: { findUnique: jest.fn() },
  pOSCheckoutWorkspace: { findFirst: jest.fn(), updateMany: jest.fn() },
  salesOrder: {
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  pOSSession: {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  pOSStation: {
    updateMany: jest.fn(),
  },
  pOSCommitResult: {
    findUnique: jest.fn(),
    create: jest.fn(),
    updateMany: jest.fn(),
  },
  customer: {
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  customerLedgerEntry: {
    create: jest.fn(),
  },
  inventoryLevel: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    create: jest.fn(),
  },
  inventoryTransaction: {
    create: jest.fn(),
    findMany: jest.fn(),
  },
  cashDrawer: {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  cashDrawerTransaction: {
    create: jest.fn(),
    findMany: jest.fn(),
  },
  payment: {
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  paymentTransaction: {
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  paymentRefund: {
    create: jest.fn(),
  },
  item: {
    findFirst: jest.fn(),
  },
  location: {
    findFirst: jest.fn(),
  },
  businessEvent: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
  },
  closeRun: {
    findMany: jest.fn(),
  },
}

function decimal(value: number | string) {
  return new Prisma.Decimal(value)
}

function draftSaleFixture() {
  return {
    id: "sale-1",
    orderNumber: "POS-20260610-0001",
    organizationId: "org-1",
    locationId: "loc-1",
    terminalId: "terminal-1",
    sessionId: "session-1",
    customerId: "customer-1",
    createdById: "cashier-1",
    subtotal: decimal(100),
    total: decimal(118),
    taxAmount: decimal(18),
    discount: decimal(0),
    organization: {
      country: "CM",
      currency: "XAF",
    },
    customer: {
      id: "customer-1",
      code: "CUST-001",
      currentBalance: decimal(0),
      creditLimit: decimal(1000),
    },
    lines: [
      {
        id: "line-1",
        itemId: "item-1",
        quantity: decimal(2),
        unitPrice: decimal(50),
        discount: decimal(0),
        taxRate: decimal(18),
        taxAmount: decimal(18),
        lineTotal: decimal(118),
        item: {
          id: "item-1",
          sku: "SKU-1",
          nameEn: "Fiscal item",
          nameFr: null,
          costPrice: decimal(20),
          trackInventory: true,
          inventoryLevels: [
            {
              id: "level-1",
              locationId: "loc-1",
              quantityOnHand: decimal(10),
              quantityAvailable: decimal(10),
              averageCost: decimal(30),
              totalValue: decimal(300),
              version: 7,
            },
          ],
        },
      },
    ],
  }
}

function activeSessionFixture() {
  return {
    id: "session-1",
    expectedBalance: decimal(50_000),
    terminal: {
      id: "terminal-1",
      organizationId: "org-1",
      locationId: "loc-1",
      currentSessionId: "session-1",
      isActive: true,
    },
    cashDrawerTransactions: [
      {
        cashDrawer: {
          id: "drawer-1",
          isOpen: true,
          currentBalance: decimal(50_000),
          expectedBalance: decimal(50_000),
        },
      },
    ],
  }
}

function completedSaleFixture() {
  return {
    ...draftSaleFixture(),
    status: "COMPLETED",
    paymentStatus: "PAID",
    notes: null,
    discount: decimal(0),
    customer: {
      id: "customer-1",
      code: "CUST-001",
      currentBalance: decimal(0),
    },
    payments: [
      {
        id: "payment-1",
        paymentNumber: "PAY-20260610-0001",
        amount: decimal(118),
        method: "CASH",
        status: "PAID",
        refundedAmount: decimal(0),
        deletedAt: null,
        refunds: [],
      },
    ],
  }
}

function commitInput() {
  return {
    expectedCartRevision: posCartRevision(draftSaleFixture()),
    organizationId: "org-1",
    userId: "cashier-1",
    clientCommitId: "pos-commit-1",
    salesOrderId: "sale-1",
    locationId: "loc-1",
    terminalId: "terminal-1",
    sessionId: "session-1",
    customerId: "customer-1",
    tenders: [
      {
        method: "CASH" as const,
        amount: 118,
      },
    ],
    receipt: { channel: "NONE" as const },
  }
}

function completedCommitRecord() {
  const completion = mockDb.pOSCommitResult.updateMany.mock.calls.at(-1)?.[0]
  if (!completion) throw new Error("Expected a completed POS commit result write")

  return {
    id: "pos-commit-result-1",
    organizationId: "org-1",
    locationId: "loc-1",
    terminalId: "terminal-1",
    sessionId: "session-1",
    salesOrderId: "sale-1",
    actorId: "cashier-1",
    clientCommitId: "pos-commit-1",
    requestHash: completion.where.requestHash,
    requestSchemaVersion: 1,
    status: "COMPLETED" as const,
    resultEnvelope: completion.data.resultEnvelope,
    resultHash: completion.data.resultHash,
  }
}

function committedCommitRecord() {
  const commit = mockTx.pOSCommitResult.updateMany.mock.calls.at(-1)?.[0]
  if (!commit) throw new Error("Expected a committed POS commit result write")

  return {
    id: "pos-commit-result-1",
    organizationId: "org-1",
    locationId: "loc-1",
    terminalId: "terminal-1",
    sessionId: "session-1",
    salesOrderId: "sale-1",
    actorId: "cashier-1",
    clientCommitId: "pos-commit-1",
    requestHash: commit.where.requestHash,
    requestSchemaVersion: 1,
    status: "COMMITTED" as const,
    resultEnvelope: commit.data.resultEnvelope,
    resultHash: commit.data.resultHash,
  }
}

function correctionInput(reason = "Customer requested return") {
  return {
    organizationId: "org-1",
    userId: "cashier-1",
    salesOrderId: "sale-1",
    locationId: "loc-1",
    terminalId: "terminal-1",
    sessionId: "session-1",
    reason,
  }
}

describe("commitPOSSale accounting wiring", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTx.$queryRaw.mockReset().mockResolvedValue([{ id: "payment-transaction-1" }])
    mockTx.organizationAccountingSettings.findUnique.mockReset().mockResolvedValue({ baseCurrency: "XAF" })
    ;(assertModuleNewWorkInTx as jest.Mock).mockReset().mockResolvedValue(undefined)
    mockEnsurePostedReceivable.mockResolvedValue({
      document: { id: "receivable-document-1" },
      state: { id: "receivable-state-1" },
      replayed: false,
    })
    mockVoidReceivable.mockResolvedValue({ state: { id: "void-state-1" }, replayed: false })
    mockDb.$transaction.mockImplementation(async (handler: (tx: typeof mockTx) => Promise<unknown>) => handler(mockTx))
    mockTx.salesOrder.findFirst.mockResolvedValue(draftSaleFixture())
    mockTx.pOSCommitResult.findUnique.mockResolvedValue(null)
    mockTx.pOSCommitResult.create.mockResolvedValue({ id: "pos-commit-result-1" })
    mockTx.pOSCommitResult.updateMany.mockResolvedValue({ count: 1 })
    mockDb.pOSCommitResult.findUnique.mockResolvedValue(null)
    mockDb.pOSCommitResult.findFirst.mockResolvedValue(null)
    mockDb.pOSCommitResult.updateMany.mockResolvedValue({ count: 1 })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-conflict-1" })
    mockTx.pOSSession.findFirst.mockResolvedValue(activeSessionFixture())
    mockTx.customer.findFirst.mockResolvedValue({
      id: "customer-1",
      code: "CUST-001",
      currentBalance: decimal(0),
      creditLimit: decimal(1000),
    })
    mockTx.customer.updateMany.mockResolvedValue({ count: 1 })
    mockTx.customerLedgerEntry.create.mockResolvedValue({ id: "customer-ledger-entry-1" })
    mockGetOpenPeriodForDate.mockResolvedValue({ id: "period-1" })
    mockTx.item.findFirst.mockResolvedValue({
      id: "item-1",
      sku: "SKU-1",
      nameEn: "Fiscal item",
      organizationId: "org-1",
      trackInventory: true,
      costPrice: decimal(20),
    })
    mockTx.location.findFirst.mockResolvedValue({
      id: "loc-1",
      organizationId: "org-1",
      allowNegativeStock: false,
    })
    mockTx.inventoryLevel.findUnique.mockResolvedValue({
      id: "level-1",
      itemId: "item-1",
      locationId: "loc-1",
      quantityOnHand: decimal(10),
      quantityAvailable: decimal(10),
      quantityReserved: decimal(0),
      averageCost: decimal(30),
      totalValue: decimal(300),
      version: 7,
    })
    mockTx.inventoryLevel.create.mockResolvedValue({ id: "level-1" })
    mockTx.inventoryLevel.updateMany.mockResolvedValue({ count: 1 })
    mockTx.inventoryTransaction.findMany.mockResolvedValue([
      {
        id: "sale-movement-1",
        itemId: "item-1",
        quantity: decimal(-2),
        totalCost: decimal(60),
      },
    ])
    mockTx.closeRun.findMany.mockResolvedValue([])
    mockTx.inventoryTransaction.create.mockResolvedValue({ id: "inventory-transaction-1" })
    mockTx.payment.findFirst.mockResolvedValue(null)
    mockTx.payment.create.mockResolvedValue({ id: "payment-1" })
    mockTx.payment.update.mockResolvedValue({ id: "payment-1" })
    mockTx.paymentTransaction.findFirst.mockResolvedValue(null)
    mockTx.paymentTransaction.updateMany.mockResolvedValue({ count: 1 })
    mockTx.paymentRefund.create.mockResolvedValue({ id: "refund-1" })
    mockTx.businessEvent.findUnique.mockResolvedValue(null)
    mockTx.businessEvent.create.mockImplementation(async (args) => ({
      id: "business-event-1",
      ...args.data,
      outboxMessages: args.data.outboxMessages.create,
    }))
    mockTx.pOSSession.update.mockResolvedValue({ id: "session-1" })
    mockTx.pOSSession.updateMany.mockResolvedValue({ count: 1 })
    mockTx.cashDrawer.findFirst.mockResolvedValue({
      id: "drawer-1", isOpen: true, currentBalance: decimal(50_000), expectedBalance: decimal(50_000),
    })
    mockTx.cashDrawerTransaction.findMany.mockResolvedValue(activeSessionFixture().cashDrawerTransactions)
    mockTx.cashDrawer.updateMany.mockResolvedValue({ count: 1 })
    mockTx.salesOrder.updateMany.mockResolvedValue({ count: 1 })
    mockTx.salesOrder.update.mockResolvedValue({
      id: "sale-1",
      status: "COMPLETED",
      paymentStatus: "PAID",
    })
    mockTx.auditLog.create.mockResolvedValue({ id: "audit-1" })
    mockPostSale.mockResolvedValue({ id: "sale-je-1", entryNumber: "VT-20260610-0001", postingBatchId: "batch-1" })
    mockPostPayment.mockResolvedValue({ id: "payment-je-1", entryNumber: "BQ-20260610-0002" })
    mockPostRefund.mockResolvedValue({ id: "refund-je-1", entryNumber: "RF-20260610-0001", postingBatchId: "refund-batch-1" })
    mockPostVoid.mockResolvedValue({ id: "void-je-1", entryNumber: "VD-20260610-0001", postingBatchId: "void-batch-1" })
    mockCreateFiscalDocumentFromPostedSource.mockResolvedValue({
      id: "fiscal-doc-1",
      status: "QUEUED",
      authorityChannel: "CM_DGI_E_SERVICES_PORTAL",
      submissions: [{ id: "submission-1", status: "PENDING" }],
    })
    mockGetSalesReceipt.mockResolvedValue({ receipt: { id: "receipt-1" } })
    mockSendReceipt.mockResolvedValue(null)
  })

  it.each([
    { currency: "XAF", settings: null },
    { currency: "XAF", settings: { baseCurrency: "EUR" } },
    { currency: "EUR", settings: { baseCurrency: "XAF" } },
    { currency: "EUR", settings: { baseCurrency: "EUR" } },
    { currency: "", settings: { baseCurrency: "XAF" } },
  ])("refuses new sales, refunds and voids before any financial claim for %j", async ({ currency, settings }) => {
    mockTx.organizationAccountingSettings.findUnique.mockResolvedValue(settings)
    const organization = { country: "CM", currency }
    const sale = { ...draftSaleFixture(), organization }
    mockTx.salesOrder.findFirst.mockResolvedValueOnce(sale).mockResolvedValue({ ...completedSaleFixture(), organization })
    const denied = { code: "BUSINESS_RULE_VIOLATION", message: expect.stringMatching(/XAF/) }
    await expect(commitPOSSale({ ...commitInput(), expectedCartRevision: posCartRevision(sale), currency: "XAF" })).rejects.toMatchObject(denied)
    await expect(refundPOSSale(correctionInput())).rejects.toMatchObject(denied)
    await expect(voidPOSSale(correctionInput())).rejects.toMatchObject(denied)
    expect(mockTx.organizationAccountingSettings.findUnique).toHaveBeenCalledWith({ where: { organizationId: "org-1" }, select: { baseCurrency: true } })
    for (const effect of [mockTx.pOSCommitResult.create, mockTx.pOSSession.updateMany, mockTx.salesOrder.updateMany,
      mockTx.inventoryTransaction.create, mockTx.cashDrawer.updateMany, mockTx.payment.create, mockTx.paymentRefund.create,
      mockPostSale, mockPostPayment, mockPostRefund, mockPostVoid, mockTx.businessEvent.create]) expect(effect).not.toHaveBeenCalled()
  })

  it("P05 rejects replacing the retained commit identity before financial work", async () => {
    const input = { ...commitInput(), checkoutLeaseId: "00000000-0000-4000-8000-000000000001" }
    const sale = draftSaleFixture()
    mockTx.salesOrder.findFirst.mockResolvedValue({ ...sale, lines: sale.lines.map(line => ({
      ...line, item: { ...line.item, sellingPrice: line.unitPrice, taxRate: { rate: line.taxRate } },
    })) })
    mockTx.pOSCheckoutWorkspace.findFirst.mockResolvedValue({
      leaseId: input.checkoutLeaseId, leaseExpiresAt: new Date(Date.now() + 60_000),
      pendingRequest: { ...input, clientCommitId: "pos-original-retained" },
    })
    mockTx.pOSCheckoutWorkspace.updateMany.mockResolvedValue({ count: 1 })

    await expect(commitPOSSale(input)).rejects.toThrow("POS_CHECKOUT_RECOVERY_REQUIRED")
    expect(mockTx.salesOrder.findFirst).not.toHaveBeenCalled()
    expect(mockTx.pOSCommitResult.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
    expect(mockPostPayment).not.toHaveBeenCalled()
  })

  it("P05 preserves the matching retained identity and original outcome on retry", async () => {
    const input = { ...commitInput(), checkoutLeaseId: "00000000-0000-4000-8000-000000000001" }
    const sale = draftSaleFixture()
    mockTx.salesOrder.findFirst.mockResolvedValue({ ...sale, lines: sale.lines.map(line => ({
      ...line, item: { ...line.item, sellingPrice: line.unitPrice, taxRate: { rate: line.taxRate } },
    })) })
    const retained = { ...input }
    mockTx.pOSCheckoutWorkspace.findFirst.mockResolvedValue({
      leaseId: input.checkoutLeaseId, leaseExpiresAt: new Date(Date.now() + 60_000), pendingRequest: retained,
    })
    mockTx.pOSCheckoutWorkspace.updateMany.mockResolvedValue({ count: 1 })
    const original = await commitPOSSale(input)
    const effects = {
      payments: mockTx.payment.create.mock.calls.length,
      stock: mockTx.inventoryTransaction.create.mock.calls.length,
      salePosting: mockPostSale.mock.calls.length,
      paymentPosting: mockPostPayment.mock.calls.length,
    }
    mockTx.pOSCommitResult.findUnique.mockResolvedValue(completedCommitRecord())
    await expect(commitPOSSale(input)).resolves.toEqual({ ...original, replayed: true })
    expect(original.clientCommitId).toBe(retained.clientCommitId)
    expect(retained).toEqual(input)
    expect(mockTx.payment.create).toHaveBeenCalledTimes(effects.payments)
    expect(mockTx.inventoryTransaction.create).toHaveBeenCalledTimes(effects.stock)
    expect(mockPostSale).toHaveBeenCalledTimes(effects.salePosting)
    expect(mockPostPayment).toHaveBeenCalledTimes(effects.paymentPosting)
  })

  it("requires a fresh review if live prices changed before a browser submission", async () => {
    const input = { ...commitInput(), checkoutLeaseId: "00000000-0000-4000-8000-000000000001" }
    const sale = draftSaleFixture()
    mockTx.salesOrder.findFirst.mockResolvedValue({ ...sale, lines: sale.lines.map(line => ({ ...line, item: { ...line.item, sellingPrice: line.unitPrice.plus(1), taxRate: { rate: line.taxRate } } })) })
    mockTx.pOSCheckoutWorkspace.findFirst.mockResolvedValue({ leaseId: input.checkoutLeaseId, leaseExpiresAt: new Date(Date.now() + 60_000), pendingRequest: input })
    mockTx.pOSCheckoutWorkspace.updateMany.mockResolvedValue({ count: 1 })
    await expect(commitPOSSale(input)).rejects.toThrow("POS_CHECKOUT_PRICES_CHANGED")
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
    expect(mockTx.pOSCommitResult.create).not.toHaveBeenCalled()
  })

  it("posts the completed sale and captured POS payment inside the same transaction", async () => {
    const result = await commitPOSSale(commitInput())

    expect(result).toMatchObject({
      saleId: "sale-1",
      orderNumber: "POS-20260610-0001",
      fiscalDocument: null,
      fiscalization: {
        requestId: "pos-sale:sale-1:fiscalization:v1",
        status: "PENDING",
        watermark: "NOT FOR STATUTORY USE",
      },
      status: "COMPLETED",
      paymentStatus: "PAID",
      accountingMovements: {
        saleJournalEntry: {
          id: "sale-je-1",
          entryNumber: "VT-20260610-0001",
        },
        paymentJournalEntries: [
          {
            id: "payment-je-1",
            entryNumber: "BQ-20260610-0002",
          },
        ],
        totalDebits: 178,
        totalCredits: 178,
      },
    })
    expect(mockTx.customer.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "customer-1",
        organizationId: "org-1",
        OR: expect.arrayContaining([{
          locationAssignments: {
            some: { organizationId: "org-1", locationId: "loc-1" },
          },
        }]),
      }),
    }))
    expect(mockPostSale).toHaveBeenCalledWith(
      "org-1",
      expect.objectContaining({
        currency: "XAF",
        salesOrderId: "sale-1",
        actorId: "cashier-1",
        costAmount: expect.any(Prisma.Decimal),
      }),
      mockTx,
    )
    expect(mockPostSale.mock.calls[0][1].costAmount.eq(60)).toBe(true)
    expect(mockPostPayment).toHaveBeenCalledWith(
      "org-1",
      expect.objectContaining({
        currency: "XAF",
        paymentId: "payment-1",
        actorId: "cashier-1",
      }),
      mockTx,
    )
    expect(mockCreateFiscalDocumentFromPostedSource).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.update.mock.invocationCallOrder[0]).toBeLessThan(
      mockPostSale.mock.invocationCallOrder[0],
    )
    expect(mockTx.payment.create.mock.invocationCallOrder[0]).toBeLessThan(
      mockPostPayment.mock.invocationCallOrder[0],
    )
    expect(mockTx.payment.findFirst).not.toHaveBeenCalled()
    expect(mockTx.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          salesOrderId: "sale-1",
          method: "CASH",
          status: "PAID",
        }),
      }),
    )
    expect(mockTx.pOSCommitResult.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: "org-1",
        locationId: "loc-1",
        terminalId: "terminal-1",
        sessionId: "session-1",
        salesOrderId: "sale-1",
        actorId: "cashier-1",
        clientCommitId: "pos-commit-1",
        requestSchemaVersion: 1,
        status: "CLAIMED",
      }),
    })
    expect(mockTx.closeRun.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-1",
        }),
      }),
    )
    expect(mockTx.pOSSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "session-1",
          organizationId: "org-1",
          terminalId: "terminal-1",
          locationId: "loc-1",
          userId: "cashier-1",
          status: "ACTIVE",
        },
      }),
    )
    expect(mockTx.salesOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: "sale-1",
        organizationId: "org-1",
        locationId: "loc-1",
        terminalId: "terminal-1",
        sessionId: "session-1",
        createdById: "cashier-1",
        status: "DRAFT",
        deletedAt: null,
      },
      data: { status: "COMPLETED" },
    })
    expect(mockTx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entityType: "FinanceLedger",
          changes: expect.objectContaining({
            saleJournalEntryId: "sale-je-1",
            paymentJournalEntryIds: ["payment-je-1"],
          }),
        }),
      }),
    )
    expect(mockTx.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          eventType: "pos.sale.finalized",
          eventSource: "POS",
          idempotencyKey: "pos-sale:sale-1:finalized",
          sourceType: "POS_SALE",
          sourceId: "sale-1",
          postingBatchId: "batch-1",
          payload: expect.objectContaining({
            currency: "XAF",
            fiscalization: expect.objectContaining({
              requestId: "pos-sale:sale-1:fiscalization:v1",
              status: "PENDING",
              watermark: "NOT FOR STATUTORY USE",
            }),
          }),
          outboxMessages: {
            create: expect.arrayContaining([
              expect.objectContaining({
                organizationId: "org-1",
                channel: "NOTIFICATION",
                eventName: "pos.sale.finalized",
                idempotencyKey: "POS:pos-sale:sale-1:finalized:NOTIFICATION:pos.sale.finalized",
              }),
              expect.objectContaining({
                organizationId: "org-1",
                channel: "FISCALIZATION",
                eventName: "pos.sale.fiscalization.requested",
                idempotencyKey: "pos-sale:sale-1:fiscalization:v1",
              }),
            ]),
          },
        }),
        include: { outboxMessages: true },
      }),
    )
    expect(mockGetSalesReceipt).toHaveBeenCalledWith({
      salesOrderId: "sale-1",
      organizationId: "org-1",
    })
    expect(mockDb.pOSCommitResult.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "pos-commit-result-1",
          organizationId: "org-1",
          status: "COMMITTED",
        }),
        data: expect.objectContaining({
          status: "COMPLETED",
          completedAt: expect.any(Date),
        }),
      }),
    )
  })

  it("denies a new commit before any sale, payment, stock or ledger effect", async () => {
    ;(assertModuleNewWorkInTx as jest.Mock).mockRejectedValueOnce(new ModuleNewWorkStoppedError({
      organizationId: "org-1", moduleSlug: "pos", operation: "pos.sale.commit",
    }, ["pos"]))
    await expect(commitPOSSale({ ...commitInput(), acceptedOfflineEventId: "forged-event", continuation: true }))
      .rejects.toMatchObject({ code: "FORBIDDEN", metadata: { reason: "MODULE_NEW_WORK_STOPPED" } })
    expect(assertModuleNewWorkInTx).toHaveBeenCalledWith(mockTx, {
      organizationId: "org-1", moduleSlug: "pos", operation: "pos.sale.commit",
    })
    expect(mockTx.salesOrder.findFirst).not.toHaveBeenCalled()
    expect(mockTx.pOSCommitResult.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it("returns the immutable original result for an identical client commit retry even after admission stops", async () => {
    const original = await commitPOSSale(commitInput())
    const existing = completedCommitRecord()
    const saleReads = mockTx.salesOrder.findFirst.mock.calls.length
    const paymentWrites = mockTx.payment.create.mock.calls.length
    const stockWrites = mockTx.inventoryTransaction.create.mock.calls.length
    const ledgerWrites = mockPostSale.mock.calls.length
    mockTx.pOSCommitResult.findUnique.mockResolvedValue(existing)
    mockTx.organizationAccountingSettings.findUnique.mockClear().mockResolvedValue(null)
    ;(assertModuleNewWorkInTx as jest.Mock).mockClear().mockRejectedValue(new Error("New work stopped"))

    const replay = await commitPOSSale(commitInput())

    expect(replay).toEqual({ ...original, replayed: true })
    expect(mockTx.organizationAccountingSettings.findUnique).not.toHaveBeenCalled()
    expect(assertModuleNewWorkInTx).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.findFirst).toHaveBeenCalledTimes(saleReads)
    expect(mockTx.payment.create).toHaveBeenCalledTimes(paymentWrites)
    expect(mockTx.inventoryTransaction.create).toHaveBeenCalledTimes(stockWrites)
    expect(mockPostSale).toHaveBeenCalledTimes(ledgerWrites)
    expect(mockDb.pOSCommitResult.updateMany).toHaveBeenCalledTimes(1)
  })

  it("recovers a PostgreSQL unique-claim race as an exact replay", async () => {
    const original = await commitPOSSale(commitInput())
    const existing = completedCommitRecord()
    const paymentWrites = mockTx.payment.create.mock.calls.length
    const ledgerWrites = mockPostSale.mock.calls.length
    mockDb.$transaction.mockRejectedValueOnce({
      name: "PrismaClientKnownRequestError",
      code: "P2002",
      clientVersion: "6.19.3",
      meta: {
        target: ["organizationId", "terminalId", "clientCommitId"],
      },
    })
    mockDb.pOSCommitResult.findUnique.mockResolvedValue(existing)

    await expect(commitPOSSale(commitInput())).resolves.toEqual({
      ...original,
      replayed: true,
    })
    expect(mockTx.payment.create).toHaveBeenCalledTimes(paymentWrites)
    expect(mockPostSale).toHaveBeenCalledTimes(ledgerWrites)
  })

  it("rejects and audits reuse of a client commit id with a changed payload", async () => {
    await commitPOSSale(commitInput())
    const existing = completedCommitRecord()
    const paymentWrites = mockTx.payment.create.mock.calls.length
    const ledgerWrites = mockPostSale.mock.calls.length
    mockTx.pOSCommitResult.findUnique.mockResolvedValue(existing)

    await expect(commitPOSSale({
      ...commitInput(),
      notes: "Changed after the original response was lost",
    })).rejects.toMatchObject({
      code: "DUPLICATE_KEY_CONFLICT",
      status: 409,
    })

    expect(mockDb.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entityType: "POSCommitResult",
        entityId: "pos-commit-result-1",
        action: "POS_SALE_COMMIT_IDEMPOTENCY_CONFLICT",
        organizationId: "org-1",
        userId: "cashier-1",
        changes: expect.objectContaining({
          clientCommitId: "pos-commit-1",
          existingRequestHash: existing.requestHash,
          attemptedRequestHash: expect.any(String),
        }),
      }),
    })
    expect(mockTx.payment.create).toHaveBeenCalledTimes(paymentWrites)
    expect(mockPostSale).toHaveBeenCalledTimes(ledgerWrites)
  })

  it("safely completes receipt hydration after a response loss without reposting the sale", async () => {
    await commitPOSSale(commitInput())
    const existing = committedCommitRecord()
    const paymentWrites = mockTx.payment.create.mock.calls.length
    const ledgerWrites = mockPostSale.mock.calls.length
    mockTx.pOSCommitResult.findUnique.mockResolvedValue(existing)
    mockDb.pOSCommitResult.updateMany.mockClear()
    mockDb.pOSCommitResult.updateMany.mockResolvedValue({ count: 1 })
    mockGetSalesReceipt.mockResolvedValueOnce({
      receipt: { id: "receipt-recovered" },
      digitalReceiptUrl: "",
    })

    const replay = await commitPOSSale(commitInput())

    expect(replay).toMatchObject({
      replayed: true,
      saleId: "sale-1",
      receiptStatus: "READY",
      receipt: { receipt: { id: "receipt-recovered" }, digitalReceiptUrl: "" },
    })
    expect(mockTx.payment.create).toHaveBeenCalledTimes(paymentWrites)
    expect(mockPostSale).toHaveBeenCalledTimes(ledgerWrites)
    expect(mockDb.pOSCommitResult.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "COMMITTED" }),
        data: expect.objectContaining({ status: "COMPLETED" }),
      }),
    )
  })

  it("rejects a cross-location customer before claiming or posting the sale", async () => {
    mockTx.customer.findFirst.mockResolvedValue(null)

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({
      message: POS_CUSTOMER_LOCATION_MISMATCH,
      status: 404,
    })

    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it("rejects a terminal that no longer points to the cashier session", async () => {
    mockTx.pOSSession.findFirst.mockResolvedValue({
      ...activeSessionFixture(),
      terminal: {
        ...activeSessionFixture().terminal,
        currentSessionId: "session-other",
      },
    })

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
      message: "Terminal and active cashier shift state do not match",
    })

    expect(mockTx.customer.findFirst).not.toHaveBeenCalled()
    expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
  })

  it("rejects inconsistent server cart totals before claiming stock or money", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue({
      ...draftSaleFixture(),
      total: decimal(119),
    })

    await expect(commitPOSSale({ ...commitInput(), expectedCartRevision: posCartRevision({ ...draftSaleFixture(), total: decimal(119) }) })).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
      message: "Cart totals changed; refresh the cart before completing the sale",
    })

    expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it("claims the terminal-linked session balance and compare-and-swaps the opening drawer for cash", async () => {
    const result = await commitPOSSale({
      ...commitInput(),
      tenders: [{ method: "CASH" as const, amount: 120 }],
    })

    expect(result).toMatchObject({ amountPaid: 118, changeDue: 2 })
    expect(mockTx.pOSSession.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "session-1",
        expectedBalance: expect.any(Prisma.Decimal),
        terminal: {
          is: {
            id: "terminal-1",
            organizationId: "org-1",
            locationId: "loc-1",
            currentSessionId: "session-1",
            isActive: true,
          },
        },
      }),
      data: { status: "ACTIVE" },
    })
    const sessionClaim = mockTx.pOSSession.updateMany.mock.calls[0][0]
    expect(sessionClaim.where.expectedBalance.eq("50000.00")).toBe(true)
    expect(mockTx.cashDrawer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "drawer-1",
        isOpen: true,
        currentBalance: expect.any(Prisma.Decimal),
        expectedBalance: expect.any(Prisma.Decimal),
      },
      data: {
        currentBalance: expect.any(Prisma.Decimal),
        expectedBalance: expect.any(Prisma.Decimal),
      },
    })
    const drawerClaim = mockTx.cashDrawer.updateMany.mock.calls[0][0]
    expect(drawerClaim.where.currentBalance.eq("50000.00")).toBe(true)
    expect(drawerClaim.where.expectedBalance.eq("50000.00")).toBe(true)
    expect(drawerClaim.data.currentBalance.eq("50118.00")).toBe(true)
    expect(drawerClaim.data.expectedBalance.eq("50118.00")).toBe(true)
    expect(mockTx.cashDrawerTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        cashDrawerId: "drawer-1",
        sessionId: "session-1",
        type: "SALE",
        amount: expect.any(Prisma.Decimal),
        balanceBefore: expect.any(Prisma.Decimal),
        balanceAfter: expect.any(Prisma.Decimal),
      }),
    })
  })

  it("stops downstream payment and ledger writes when the cash drawer compare-and-swap is lost", async () => {
    mockTx.cashDrawer.updateMany.mockResolvedValueOnce({ count: 0 })

    await expect(commitPOSSale({
      ...commitInput(),
      tenders: [{ method: "CASH" as const, amount: 118 }],
    })).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
      message: "Cash drawer changed; refresh before completing the sale",
    })

    expect(mockTx.cashDrawerTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
    expect(mockPostPayment).not.toHaveBeenCalled()
  })

  it("retains the on-account receivable and customer-ledger behavior", async () => {
    // The credit check locks the customer, discovers the delivery credit view
    // and includes pending shipments before it updates the customer balance.
    mockTx.$queryRaw
      .mockResolvedValueOnce([{ ...draftSaleFixture().customer, isActive: true, currency: "XAF" }])
      .mockResolvedValueOnce([{ installed: true }])
      .mockResolvedValueOnce([{ exposure: decimal(0), mixedCurrency: false, invalid: false }])
    mockTx.salesOrder.update.mockResolvedValueOnce({
      id: "sale-1",
      status: "COMPLETED",
      paymentStatus: "PENDING",
    })
    const result = await commitPOSSale({
      ...commitInput(),
      tenders: [
        {
          method: "ON_ACCOUNT" as const,
          amount: 118,
        },
      ],
    })
    expect(result).toMatchObject({ amountPaid: 0, onAccountAmount: 118, paymentStatus: "PENDING" })
    expect(mockEnsurePostedReceivable).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({ organizationId: "org-1", salesOrderId: "sale-1" }),
    )
    expect(mockTx.customerLedgerEntry.create).toHaveBeenCalled()
    expect(mockTx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ method: "CREDIT", status: "PENDING" }),
    }))
    expect(mockTx.paymentTransaction.findFirst).not.toHaveBeenCalled()
    expect(mockPostPayment).not.toHaveBeenCalled()
  })

  it("rejects email receipt delivery before opening a transaction", async () => {
    await expect(commitPOSSale({
      ...commitInput(),
      receipt: {
        channel: "EMAIL",
        destination: "customer@example.test",
        locale: "EN",
      },
    })).rejects.toThrow(
      "This development POS pilot supports an on-screen non-statutory receipt only; delivery channels are disabled",
    )

    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
  })

  it("rejects WhatsApp receipt delivery before opening a transaction", async () => {
    await expect(commitPOSSale({
      ...commitInput(),
      receipt: {
        channel: "WHATSAPP",
        destination: "+237699000000",
        locale: "EN",
        whatsAppCustomerOptInConfirmed: true,
      },
    })).rejects.toThrow(
      "This development POS pilot supports an on-screen non-statutory receipt only; delivery channels are disabled",
    )

    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
  })

  it("rejects store credit before opening a transaction or producing sale effects", async () => {
    const input = {
      ...commitInput(),
      tenders: [
        {
          method: "STORE_CREDIT" as const,
          amount: 118,
          reference: "UNVERIFIED-INSTRUMENT",
        },
      ],
    }

    await expect(commitPOSSale(input)).rejects.toThrow(
      "Store credit tender is unavailable until an authoritative store-credit instrument ledger is implemented",
    )

    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.update).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.customer.update).not.toHaveBeenCalled()
    expect(mockTx.customerLedgerEntry.create).not.toHaveBeenCalled()
    expect(mockTx.cashDrawerTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockTx.auditLog.create).not.toHaveBeenCalled()
    expect(mockTx.businessEvent.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
    expect(mockPostPayment).not.toHaveBeenCalled()
    expect(mockGetSalesReceipt).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
  })

  it("does not return a committed sale or receipt when payment posting fails", async () => {
    mockPostPayment.mockRejectedValueOnce(new Error("payment posting failed"))

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: "POS sale could not be completed safely",
    })

    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).toHaveBeenCalledTimes(1)
    expect(mockCreateFiscalDocumentFromPostedSource).not.toHaveBeenCalled()
    expect(mockGetSalesReceipt).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
    expectNoAuditAction("POS_SALE_POSTED")
    expectNoAuditAction("POS_SALE_COMMIT")
    expectNoBusinessEvent("pos.sale.finalized")
  })

  it("does not post payment, audit, or receipt when sale posting fails", async () => {
    mockPostSale.mockRejectedValueOnce(new Error("sale posting failed"))

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: "POS sale could not be completed safely",
    })

    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).not.toHaveBeenCalled()
    expect(mockCreateFiscalDocumentFromPostedSource).not.toHaveBeenCalled()
    expect(mockGetSalesReceipt).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
    expectNoAuditAction("POS_SALE_POSTED")
    expectNoAuditAction("POS_SALE_COMMIT")
    expectNoBusinessEvent("pos.sale.finalized")
  })

  it("does not finalize audit, event, or receipt when sale posting lacks a batch", async () => {
    mockPostSale.mockResolvedValueOnce({ id: "sale-je-1", entryNumber: "VT-20260610-0001", postingBatchId: null })

    await expect(commitPOSSale(commitInput())).rejects.toThrow(
      "POS sale posting did not produce the required ledger posting batch.",
    )

    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).toHaveBeenCalledTimes(1)
    expect(mockGetSalesReceipt).not.toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
    expectNoAuditAction("POS_SALE_POSTED")
    expectNoAuditAction("POS_SALE_COMMIT")
    expectNoBusinessEvent("pos.sale.finalized")
  })

  it("uses a stable tenant-scoped fiscalization request idempotency key", async () => {
    await commitPOSSale(commitInput())

    expect(mockTx.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          outboxMessages: {
            create: expect.arrayContaining([
              expect.objectContaining({
                organizationId: "org-1",
                channel: "FISCALIZATION",
                idempotencyKey: "pos-sale:sale-1:fiscalization:v1",
              }),
            ]),
          },
        }),
      }),
    )
  })

  it("does not let country-pack or fiscal adapter failures roll back the completed sale", async () => {
    mockCreateFiscalDocumentFromPostedSource.mockRejectedValueOnce(new Error("posted ledger source missing"))

    await expect(commitPOSSale(commitInput())).resolves.toMatchObject({
      saleId: "sale-1",
      fiscalization: { status: "PENDING" },
    })

    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).toHaveBeenCalledTimes(1)
    expect(mockCreateFiscalDocumentFromPostedSource).not.toHaveBeenCalled()
    expect(mockGetSalesReceipt).toHaveBeenCalled()
    expect(mockTx.businessEvent.create).toHaveBeenCalled()
  })

  it("returns committed sale truth when receipt hydration fails after the transaction", async () => {
    mockGetSalesReceipt.mockRejectedValueOnce(new Error("receipt read unavailable"))

    await expect(commitPOSSale(commitInput())).resolves.toMatchObject({
      saleId: "sale-1",
      status: "COMPLETED",
      receipt: null,
      receiptStatus: "RETRY_REQUIRED",
      delivery: null,
    })

    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).toHaveBeenCalledTimes(1)
    expect(mockTx.businessEvent.create).toHaveBeenCalled()
    expect(mockSendReceipt).not.toHaveBeenCalled()
  })

  it("blocks a manual electronic reference before opening a transaction", async () => {
    await expect(commitPOSSale({
      ...commitInput(),
      tenders: [{
        method: "CARD" as const,
        amount: 118,
        reference: "CARD-AUTH-1",
        cardLast4: "4242",
      }],
    })).rejects.toThrow(
      "Electronic tenders require provider-authoritative payment transaction evidence",
    )

    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(mockTx.payment.findFirst).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
    expect(mockPostPayment).not.toHaveBeenCalled()
    expect(mockGetSalesReceipt).not.toHaveBeenCalled()
  })

  it.each([{ code: "P2034" }, { code: "P2010", meta: { code: "40001" } }, { code: "P2010", meta: { code: "40P01" } }])("reports exhausted transaction conflicts as recoverable conflicts %#", async conflict => {
    mockDb.$transaction.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict)
    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({ code: "DATABASE_CONFLICT", status: 409 })
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2)
    expect(mockPostPayment).not.toHaveBeenCalled()
  })

  it.each(["completion write", "completion read", "missing completion"])(
    "preserves the recorded sale when post-commit %s fails",
    async (failure) => {
      if (failure === "completion write") {
        mockDb.pOSCommitResult.updateMany.mockRejectedValueOnce(new Error("database unavailable"))
      } else {
        mockDb.pOSCommitResult.updateMany.mockResolvedValueOnce({ count: 0 })
        if (failure === "completion read") {
          mockDb.pOSCommitResult.findFirst.mockRejectedValueOnce(new Error("database unavailable"))
        }
      }

      await expect(commitPOSSale(commitInput())).resolves.toMatchObject({
        saleId: "sale-1",
        status: "COMPLETED",
        replayed: false,
        receipt: null,
        receiptStatus: "RETRY_REQUIRED",
      })
      expect(mockPostSale).toHaveBeenCalledTimes(1)
      expect(mockPostPayment).toHaveBeenCalledTimes(1)
      expect(mockTx.pOSCommitResult.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: "COMMITTED" }),
      }))
    },
  )

  it("locks native proof after cart claims and before stock publication, then claims it for the paid tender", async () => {
    mockTx.paymentTransaction.findFirst.mockResolvedValueOnce({
      id: "payment-transaction-1",
      organizationId: "org-1",
      legacyPaymentId: null,
      providerAccountId: "provider-account-1",
      providerAuthorityEventId: "provider-event-1",
      direction: "INBOUND",
      state: "CONFIRMED",
      amount: decimal(118),
      currencyCode: "XAF",
      providerTransactionId: "provider-tx-1",
      providerReference: "provider-ref-1",
      confirmedAt: new Date("2026-08-18T09:00:00.000Z"),
      providerAccount: {
        id: "provider-account-1",
        organizationId: "org-1",
        providerCode: "CARD_ACQUIRER",
        displayName: "Approved acquirer",
        status: "ACTIVE",
        currencyCode: "XAF",
        paymentRail: {
          organizationId: "org-1",
          type: "CARD",
          currencyCode: "XAF",
          isActive: true,
        },
      },
      providerAuthorityEvent: {
        id: "provider-event-1",
        organizationId: "org-1",
        providerAccountId: "provider-account-1",
        providerTransactionId: "provider-tx-1",
        providerReference: "provider-ref-1",
        status: "PROCESSED",
        signatureValid: true,
        direction: "INBOUND",
        amount: decimal(118),
        currencyCode: "XAF",
        occurredAt: new Date("2026-08-18T08:59:58.000Z"),
      },
    })

    await expect(commitPOSSale({
      ...commitInput(),
      tenders: [{
        method: "CARD" as const,
        amount: 118,
        paymentTransactionId: "payment-transaction-1",
        cardLast4: "4242",
      }],
    })).resolves.toMatchObject({ paymentStatus: "PAID", amountPaid: 118 })

    expect(mockTx.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        method: "CARD",
        status: "PAID",
        transactionId: "provider-tx-1",
        authorizationCode: "provider-ref-1",
      }),
    }))
    expect(mockTx.paymentTransaction.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "payment-transaction-1",
        organizationId: "org-1",
        providerAuthorityEventId: "provider-event-1",
        legacyPaymentId: null,
      }),
      data: { legacyPaymentId: "payment-1" },
    })
    const nativeLock = mockTx.$queryRaw.mock.invocationCallOrder[0]
    expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(mockTx.$queryRaw.mock.calls[0][0].values).toEqual(["org-1", "payment-transaction-1"])
    expect(mockTx.pOSSession.updateMany.mock.invocationCallOrder[0]).toBeLessThan(nativeLock)
    expect(mockTx.salesOrder.updateMany.mock.invocationCallOrder[0]).toBeLessThan(nativeLock)
    expect(nativeLock).toBeLessThan(mockTx.paymentTransaction.findFirst.mock.invocationCallOrder[0])
    expect(nativeLock).toBeLessThan(mockTx.businessEvent.create.mock.invocationCallOrder[0])
    expect(nativeLock).toBeLessThan(mockTx.inventoryLevel.updateMany.mock.invocationCallOrder[0])
    expect(nativeLock).toBeLessThan(mockTx.paymentTransaction.updateMany.mock.invocationCallOrder[0])
    expect(mockPostPayment).toHaveBeenCalled()
  })

  it("keeps a cash commit free of native receipt locks", async () => {
    await expect(commitPOSSale(commitInput())).resolves.toMatchObject({ paymentStatus: "PAID" })
    expect(mockTx.$queryRaw).not.toHaveBeenCalled()
    expect(mockPostSale).toHaveBeenCalledTimes(1)
    expect(mockPostPayment).toHaveBeenCalledTimes(1)
  })

  it("rolls back admission when a native receipt is absent before stock publication", async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([])
    await expect(commitPOSSale({ ...commitInput(), tenders: [{ method: "CARD" as const, amount: 118, paymentTransactionId: "foreign-receipt" }] }))
      .rejects.toMatchObject({ code: "BUSINESS_RULE_VIOLATION" })
    expect(mockTx.salesOrder.updateMany).toHaveBeenCalledTimes(1)
    expect(mockTx.businessEvent.create).not.toHaveBeenCalled()
    expect(mockTx.inventoryLevel.updateMany).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it("stops before stock and payment writes when the cashier-owned active shift claim is lost", async () => {
    mockTx.pOSSession.updateMany.mockResolvedValueOnce({ count: 0 })

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({ code: "CONFLICT", status: 409 })

    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it("stops before financial side effects when another request already claimed the draft sale", async () => {
    mockTx.salesOrder.updateMany.mockResolvedValueOnce({ count: 0 })

    await expect(commitPOSSale(commitInput())).rejects.toMatchObject({ code: "CONFLICT", status: 409 })

    expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.payment.create).not.toHaveBeenCalled()
    expect(mockPostSale).not.toHaveBeenCalled()
  })

  it.each(["CARD", "MOBILE_MONEY", "BANK_TRANSFER", "STORE_CREDIT", "MIXED"])(
    "does not fabricate a %s refund or void without authoritative reversal support",
    async (method) => {
      const sale = completedSaleFixture()
      sale.payments[0].method = method
      mockTx.salesOrder.findFirst.mockResolvedValue(sale)
      for (const correct of [refundPOSSale, voidPOSSale]) {
        await expect(correct(correctionInput())).rejects.toMatchObject({
          code: "BUSINESS_RULE_VIOLATION",
          metadata: { reason: "POS_CORRECTION_PAYMENT_RAIL_UNSUPPORTED" },
        })
      }
      expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
      expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
      expect(mockTx.inventoryTransaction.create).not.toHaveBeenCalled()
      expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
      expect(mockTx.payment.update).not.toHaveBeenCalled()
      expect(mockPostRefund).not.toHaveBeenCalled()
      expect(mockPostVoid).not.toHaveBeenCalled()
    },
  )

  it("requires an active cashier-owned session for an exact return lookup", async () => {
    const { organizationId, userId, locationId, terminalId, sessionId } = correctionInput()
    const scope = { organizationId, userId, locationId, terminalId, sessionId }
    mockDb.pOSSession.findFirst.mockResolvedValueOnce(null)
    await expect(getPOSSaleReturnPreview({ ...scope, orderNumber: "POS-1001" })).rejects.toMatchObject({ code: "BUSINESS_RULE_VIOLATION" })
    expect(mockDb.salesOrder.findFirst).not.toHaveBeenCalled()
    expect(mockDb.pOSSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId, userId, locationId, terminalId, id: sessionId, status: "ACTIVE" },
    }))
  })

  it("binds the exact reference to the active scope and recognizes a recorded full cash return", async () => {
    const { organizationId, userId, locationId, terminalId, sessionId } = correctionInput()
    const scope = { organizationId, userId, locationId, terminalId, sessionId }
    mockDb.pOSSession.findFirst.mockResolvedValueOnce(activeSessionFixture())
    mockDb.salesOrder.findFirst.mockResolvedValueOnce({
      ...completedSaleFixture(),
      orderNumber: "POS-1001",
      status: "RETURNED",
      paymentStatus: "REFUNDED",
      organization: { currency: "XAF" },
      payments: [{
        ...completedSaleFixture().payments[0],
        status: "REFUNDED",
        refundedAmount: decimal(118),
        refunds: [{ status: "PROCESSED", amount: decimal(118) }],
      }],
    })
    await expect(getPOSSaleReturnPreview({ ...scope, orderNumber: "POS-1001" })).resolves.toMatchObject({
      status: "RECORDED", total: { amount: "118.00", currency: "XAF" },
    })
    expect(mockDb.salesOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId, locationId, terminalId, sessionId, channel: "POS", orderNumber: "POS-1001" }),
    }))
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  it("rejects a stale reviewed refund total before changing financial state", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue({ ...completedSaleFixture(), organization: { currency: "XAF" } })
    await expect(refundPOSSale({ ...correctionInput(), reviewedTotal: { amount: "119.00", currency: "XAF" } }))
      .rejects.toMatchObject({ code: "CONFLICT" })
    expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
    expect(mockTx.salesOrder.updateMany).not.toHaveBeenCalled()
    expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
  })

  it("refunds a fully paid cash POS sale and posts each refund inside the transaction", async () => {
    ;(assertModuleNewWorkInTx as jest.Mock).mockRejectedValue(new Error("New work stopped"))
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockTx.salesOrder.update.mockResolvedValue({
      id: "sale-1",
      status: "RETURNED",
      paymentStatus: "REFUNDED",
    })

    const result = await refundPOSSale(correctionInput())
    expect(assertModuleNewWorkInTx).not.toHaveBeenCalled()

    expect(result).toMatchObject({
      saleId: "sale-1",
      status: "RETURNED",
      paymentStatus: "REFUNDED",
      refundIds: ["refund-1"],
      refundJournalEntryIds: ["refund-je-1"],
      refundPostingBatchIds: ["refund-batch-1"],
      totalRefunded: 118,
    })
    expect(mockTx.cashDrawerTransaction.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "REFUND", cashDrawerId: "drawer-1", amount: decimal(118) }),
    }))
    expect(mockTx.paymentRefund.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: expect.any(Prisma.Decimal),
          status: "PROCESSED",
          paymentId: "payment-1",
          processedById: "cashier-1",
        }),
      }),
    )
    expect(mockTx.pOSSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "session-1",
          organizationId: "org-1",
          terminalId: "terminal-1",
          locationId: "loc-1",
          userId: "cashier-1",
          status: "ACTIVE",
        },
      }),
    )
    expect(mockTx.salesOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "sale-1",
        organizationId: "org-1",
        locationId: "loc-1",
        terminalId: "terminal-1",
        sessionId: "session-1",
        status: "COMPLETED",
        deletedAt: null,
      },
      data: expect.objectContaining({
        status: "RETURNED",
        paymentStatus: "REFUNDED",
      }),
    }))
    expect(mockPostRefund).toHaveBeenCalledWith(
      "org-1",
      expect.objectContaining({
        currency: "XAF",
        refundId: "refund-1",
        actorId: "cashier-1",
      }),
      mockTx,
    )
    expect(mockTx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "POS_SALE_REFUND",
          changes: expect.objectContaining({
            refundJournalEntryIds: ["refund-je-1"],
            refundPostingBatchIds: ["refund-batch-1"],
          }),
        }),
      }),
    )
    expect(mockTx.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          eventType: "pos.refund.issued",
          eventSource: "POS",
          idempotencyKey: "pos-refund:sale-1:refund-1",
          sourceType: "POS_REFUND",
          sourceId: "sale-1",
          payload: expect.objectContaining({ currency: "XAF" }),
          postingBatchId: "refund-batch-1",
        }),
        include: { outboxMessages: true },
      }),
    )
  })

  it.each([refundPOSSale, voidPOSSale])("uses only the opening drawer and stops if its balance claim loses", async correct => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockTx.cashDrawer.findFirst.mockResolvedValue({
      id: "older-unrelated-drawer", isOpen: true, currentBalance: decimal(999), expectedBalance: decimal(999),
    })
    mockTx.cashDrawer.updateMany.mockResolvedValueOnce({ count: 0 })
    await expect(correct(correctionInput())).rejects.toMatchObject({ code: "CONFLICT" })
    expect(mockTx.cashDrawer.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "drawer-1", isOpen: true, currentBalance: decimal(50_000), expectedBalance: decimal(50_000) },
    }))
    expect(mockTx.cashDrawer.update).not.toHaveBeenCalled()
    expect(mockTx.cashDrawerTransaction.create).not.toHaveBeenCalled()
    expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
    expect(mockTx.payment.update).not.toHaveBeenCalled()
    expect(mockPostRefund).not.toHaveBeenCalled()
    expect(mockPostVoid).not.toHaveBeenCalled()
  })

  it.each([
    { transactions: [] },
    { transactions: [{ cashDrawer: { id: "wrong", isOpen: true, currentBalance: decimal(1), expectedBalance: decimal(1) } }] },
    { transactions: [...activeSessionFixture().cashDrawerTransactions, ...activeSessionFixture().cashDrawerTransactions] },
  ])(
    "rejects missing or inconsistent opening-drawer evidence before refund outflow",
    async ({ transactions }) => {
      mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
      mockTx.cashDrawerTransaction.findMany.mockResolvedValue(transactions)
      await expect(refundPOSSale(correctionInput())).rejects.toMatchObject({ code: "CONFLICT" })
      expect(mockTx.cashDrawer.updateMany).not.toHaveBeenCalled()
      expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
    },
  )

  it.each([refundPOSSale, voidPOSSale])("rejects correction when the terminal no longer owns the shift", async correct => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    const session = activeSessionFixture()
    session.terminal.currentSessionId = "another-shift"
    mockTx.pOSSession.findFirst.mockResolvedValue(session)
    await expect(correct(correctionInput())).rejects.toMatchObject({ code: "CONFLICT" })
    expect(mockTx.pOSSession.updateMany).not.toHaveBeenCalled()
    expect(mockTx.cashDrawer.updateMany).not.toHaveBeenCalled()
    expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
  })

  it("rejects cash correction when the opening drawer cannot fund the outflow", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockTx.pOSSession.findFirst.mockResolvedValue({ ...activeSessionFixture(), expectedBalance: decimal(100) })
    mockTx.cashDrawerTransaction.findMany.mockResolvedValue([
      { cashDrawer: { id: "drawer-1", isOpen: true, currentBalance: decimal(100), expectedBalance: decimal(100) } },
    ])
    await expect(refundPOSSale(correctionInput())).rejects.toThrow("Cash drawer has insufficient funds")
    expect(mockTx.cashDrawer.updateMany).not.toHaveBeenCalled()
    expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
  })

  it("does not finalize refund audit or event when refund posting lacks a batch", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockPostRefund.mockResolvedValueOnce({ id: "refund-je-1", entryNumber: "RF-20260610-0001", postingBatchId: null })

    await expect(refundPOSSale(correctionInput())).rejects.toThrow(
      "POS refund posting refund-1 did not produce the required ledger posting batch.",
    )

    expect(mockTx.paymentRefund.create).toHaveBeenCalledTimes(1)
    expect(mockPostRefund).toHaveBeenCalledTimes(1)
    expectNoAuditAction("POS_SALE_REFUND")
    expectNoBusinessEvent("pos.refund.issued")
  })

  it("does not finalize refund audit when refund posting fails", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockPostRefund.mockRejectedValueOnce(new Error("refund posting failed"))

    await expect(refundPOSSale(correctionInput())).rejects.toThrow("refund posting failed")

    expect(mockTx.paymentRefund.create).toHaveBeenCalledTimes(1)
    expect(mockPostRefund).toHaveBeenCalledTimes(1)
    expectNoAuditAction("POS_SALE_REFUND")
    expectNoBusinessEvent("pos.refund.issued")
  })

  it("stops a duplicate refund before restock, drawer, payment, or posting side effects", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockTx.salesOrder.updateMany.mockResolvedValueOnce({ count: 0 })

    await expect(refundPOSSale(correctionInput())).rejects.toMatchObject({ code: "CONFLICT", status: 409 })

    expect(mockTx.paymentRefund.create).not.toHaveBeenCalled()
    expect(mockPostRefund).not.toHaveBeenCalled()
    expectNoBusinessEvent("pos.refund.issued")
  })

  it("voids a completed POS sale and posts the void inside the transaction", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockTx.salesOrder.update.mockResolvedValue({
      id: "sale-1",
      status: "CANCELLED",
      paymentStatus: "CANCELLED",
    })

    const result = await voidPOSSale(correctionInput("Wrong sale tendered"))

    expect(result).toMatchObject({
      saleId: "sale-1",
      status: "CANCELLED",
      paymentStatus: "CANCELLED",
      voidJournalEntryId: "void-je-1",
      voidPostingBatchId: "void-batch-1",
    })
    expect(mockTx.payment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "payment-1" },
        data: { status: "CANCELLED" },
      }),
    )
    expect(mockTx.pOSSession.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "session-1",
          organizationId: "org-1",
          terminalId: "terminal-1",
          locationId: "loc-1",
          userId: "cashier-1",
          status: "ACTIVE",
        },
      }),
    )
    expect(mockTx.salesOrder.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "sale-1",
        organizationId: "org-1",
        locationId: "loc-1",
        terminalId: "terminal-1",
        sessionId: "session-1",
        status: "COMPLETED",
        deletedAt: null,
      },
      data: expect.objectContaining({
        status: "CANCELLED",
        paymentStatus: "CANCELLED",
      }),
    }))
    expect(mockPostVoid).toHaveBeenCalledWith(
      "org-1",
      expect.objectContaining({
        currency: "XAF",
        salesOrderId: "sale-1",
        actorId: "cashier-1",
      }),
      mockTx,
    )
    expect(mockTx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "POS_SALE_VOID",
          changes: expect.objectContaining({
            voidJournalEntryId: "void-je-1",
            voidPostingBatchId: "void-batch-1",
          }),
        }),
      }),
    )
    expect(mockTx.businessEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          eventType: "pos.sale.voided",
          eventSource: "POS",
          idempotencyKey: "pos-void:sale-1:void-je-1",
          sourceType: "POS_VOID",
          sourceId: "sale-1",
          payload: expect.objectContaining({ currency: "XAF" }),
          postingBatchId: "void-batch-1",
        }),
        include: { outboxMessages: true },
      }),
    )
  })

  it("delegates an on-account void balance claim to the customer-ledger kernel", async () => {
    const sale = completedSaleFixture()
    sale.payments = [
      {
        id: "payment-credit-1",
        paymentNumber: "PAY-CREDIT-1",
        amount: decimal(118),
        method: "CREDIT",
        status: "PENDING",
        refundedAmount: decimal(0),
        deletedAt: null,
        refunds: [],
      },
    ]
    mockTx.salesOrder.findFirst.mockResolvedValue(sale)
    mockTx.customer.findFirst.mockResolvedValue({
      id: "customer-1",
      currentBalance: decimal(118),
      creditLimit: decimal(1000),
    })

    await voidPOSSale(correctionInput("Void on-account sale"))

    expect(mockTx.customer.update).not.toHaveBeenCalled()
    expect(mockTx.customer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "customer-1",
        organizationId: "org-1",
        deletedAt: null,
        currentBalance: expect.any(Prisma.Decimal),
      },
      data: { currentBalance: expect.any(Prisma.Decimal) },
    })
    const balanceClaim = mockTx.customer.updateMany.mock.calls[0][0]
    expect(balanceClaim.where.currentBalance.eq("118.00")).toBe(true)
    expect(balanceClaim.data.currentBalance.eq("0.00")).toBe(true)
    const ledgerData = mockTx.customerLedgerEntry.create.mock.calls[0][0].data
    expect(ledgerData).toMatchObject({
      customerId: "customer-1",
      organizationId: "org-1",
      type: "CREDIT_NOTE",
      description: "POS void POS-20260610-0001",
      referenceType: "CUSTOMER_RECEIVABLE_DOCUMENT",
      referenceId: "receivable-document-1",
    })
    expect(ledgerData.debit.eq("0.00")).toBe(true)
    expect(ledgerData.credit.eq("118.00")).toBe(true)
    expect(ledgerData.balanceAfter.eq("0.00")).toBe(true)
    expect(mockVoidReceivable).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        organizationId: "org-1",
        documentId: "receivable-document-1",
        actorId: "cashier-1",
        salesOrderId: "sale-1",
        reason: "Void on-account sale",
      }),
    )
  })

  it("does not finalize void audit or event when void posting lacks a batch", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockPostVoid.mockResolvedValueOnce({ id: "void-je-1", entryNumber: "VD-20260610-0001", postingBatchId: null })

    await expect(voidPOSSale(correctionInput("Wrong sale tendered"))).rejects.toThrow(
      "POS void posting did not produce the required ledger posting batch.",
    )

    expect(mockPostVoid).toHaveBeenCalledTimes(1)
    expectNoAuditAction("POS_SALE_VOID")
    expectNoBusinessEvent("pos.sale.voided")
  })

  it("does not finalize void audit when void posting fails", async () => {
    mockTx.salesOrder.findFirst.mockResolvedValue(completedSaleFixture())
    mockPostVoid.mockRejectedValueOnce(new Error("void posting failed"))

    await expect(voidPOSSale(correctionInput("Wrong sale tendered"))).rejects.toThrow("void posting failed")

    expect(mockPostVoid).toHaveBeenCalledTimes(1)
    expectNoAuditAction("POS_SALE_VOID")
    expectNoBusinessEvent("pos.sale.voided")
  })
})

describe("openPOSShift terminal safety", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(assertModuleNewWorkInTx as jest.Mock).mockReset().mockResolvedValue(undefined)
    mockDb.pOSStation.findFirst.mockResolvedValue({
      id: "terminal-1",
      name: "Till 1",
      terminalNumber: "T01",
    })
    mockDb.pOSSession.findFirst.mockResolvedValue(null)
    mockDb.$transaction.mockImplementation(
      async (handler: (tx: typeof mockTx) => Promise<unknown>) => handler(mockTx),
    )
    mockTx.pOSSession.create.mockResolvedValue({ id: "session-2", terminalId: "terminal-1" })
  })

  it("denies a new shift before drawer or terminal mutation", async () => {
    ;(assertModuleNewWorkInTx as jest.Mock).mockRejectedValueOnce(new Error("New work stopped"))
    await expect(openPOSShift({
      organizationId: "org-1", userId: "cashier-2", locationId: "loc-1", terminalId: "terminal-1", openingBalance: "0",
    })).rejects.toThrow("New work stopped")
    expect(assertModuleNewWorkInTx).toHaveBeenCalledWith(mockTx, {
      organizationId: "org-1", moduleSlug: "pos", operation: "pos.shift.open",
    })
    expect(mockTx.pOSSession.create).not.toHaveBeenCalled()
    expect(mockTx.pOSStation.updateMany).not.toHaveBeenCalled()
    expect(mockTx.cashDrawerTransaction.create).not.toHaveBeenCalled()
  })

  it("fails safely when another cashier claims a terminal after the availability read", async () => {
    mockTx.pOSStation.updateMany.mockResolvedValue({ count: 0 })

    await expect(openPOSShift({
      organizationId: "org-1",
      userId: "cashier-2",
      locationId: "loc-1",
      terminalId: "terminal-1",
      openingBalance: "0",
    })).rejects.toThrow("Terminal already has an open shift")

    expect(mockTx.pOSStation.updateMany).toHaveBeenCalledWith({
      where: {
        id: "terminal-1",
        organizationId: "org-1",
        locationId: "loc-1",
        isActive: true,
        currentSessionId: null,
      },
      data: { currentSessionId: "session-2" },
    })
    expect(mockTx.cashDrawer.findFirst).not.toHaveBeenCalled()
    expect(mockTx.cashDrawerTransaction.create).not.toHaveBeenCalled()
  })
})

jest.mock("@/services/modules/module-entitlement.service", () => ({
  evaluateModuleAccessInTx: jest.fn().mockResolvedValue({ allowed: true }),
}))
