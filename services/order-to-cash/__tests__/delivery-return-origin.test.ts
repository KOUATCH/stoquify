import { Prisma } from "@prisma/client"
import { authorizeDeliveryInTx } from "../delivery-authority"
import { readAcceptedShipmentForBillingInTx } from "../delivery-shipment-read.service"
import { readBilledDeliveryReturnOriginInTx } from "../delivery-return-origin.service"

jest.mock("../delivery-authority", () => ({ authorizeDeliveryInTx: jest.fn() }))
jest.mock("../delivery-shipment-read.service", () => ({ readAcceptedShipmentForBillingInTx: jest.fn() }))
const D = (value: string) => new Prisma.Decimal(value)
const scope = {
  organizationId: "org",
  actorId: "finance",
  sessionId: "session",
  sessionToken: "test",
  salesOrderId: "order",
  locationId: "site",
  proofId: "accepted-proof",
  shipmentLineId: "physical",
  billingOutcomeId: "invoice",
}
const physical = {
  shipmentLineId: "physical",
  salesOrderLineId: "order-line",
  itemId: "item",
  acceptedQuantity: D("1"),
  acceptedCost: D("93.37"),
  inventoryTransactionId: "original-issue",
  trackedPickId: "pick",
  serialNumber: "S2",
  batchNumber: "original-lot",
  expiryDate: "2027-01-31",
}
const proof = {
  ...scope,
  shipmentId: "shipment",
  invoiceSourceKey: "delivery-proof:accepted-proof",
  existingBillingOutcomeId: "invoice",
  lines: [physical],
}
const bill = {
  invoiceNumber: "INV-9",
  currency: "XAF",
  billingLineId: "bill-line",
  billedQuantity: D("1"),
  discount: D("0"),
  tax: D("12"),
  total: D("72"),
  merchandiseOnly: true,
  customerId: "customer",
  receivableDocumentId: "ar",
  journalEntryId: "sales-journal",
  fiscalDocumentId: "fiscal",
  issuedCurrency: "XAF",
  issueJournalEntryId: "cogs-journal",
}
const link = { shipmentLineId: "physical", acceptedQuantity: D("1"), acceptedCost: D("93.37") }
function transaction(rows: unknown[][]) {
  const $queryRaw = jest.fn()
  for (const result of rows) $queryRaw.mockResolvedValueOnce(result)
  return { $queryRaw } as unknown as Prisma.TransactionClient
}
beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(readAcceptedShipmentForBillingInTx).mockResolvedValue(proof)
})

it("checks the active Finance role and site before reading any original invoice", async () => {
  jest.mocked(authorizeDeliveryInTx).mockRejectedValue(new Error("denied"))
  const tx = transaction([])
  await expect(readBilledDeliveryReturnOriginInTx(tx, scope)).rejects.toThrow("denied")
  expect(authorizeDeliveryInTx).toHaveBeenCalledWith(tx, scope, "accounting.journal.post", "site", "read")
  expect(tx.$queryRaw).not.toHaveBeenCalled()
})

it("holds an order until its billed physical-origin schema is installed", async () => {
  await expect(
    readBilledDeliveryReturnOriginInTx(transaction([[{ id: "order" }], [{ installed: false }]]), scope),
  ).rejects.toMatchObject({ code: "REVIEW_REQUIRED" })
  expect(readAcceptedShipmentForBillingInTx).not.toHaveBeenCalled()
})

it("refuses a foreign site, another invoice on the same order, and a refused physical unit", async () => {
  await expect(readBilledDeliveryReturnOriginInTx(transaction([[]]), scope)).rejects.toMatchObject({
    code: "NOT_FOUND",
  })
  for (const changed of [{ billingOutcomeId: "sibling-invoice" }, { shipmentLineId: "refused" }]) {
    const tx = transaction([[{ id: "order" }], [{ installed: true }]])
    await expect(readBilledDeliveryReturnOriginInTx(tx, { ...scope, ...changed })).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    })
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
  }
})

it("retains the precise billed unit, original stock cost, invoice currency, GL, fiscal and AR origins", async () => {
  const tx = transaction([[{ id: "order" }], [{ installed: true }], [bill], [link]])
  const result = await readBilledDeliveryReturnOriginInTx(tx, scope)
  expect(result).toMatchObject({
    physical,
    invoiceAmounts: { merchandiseNet: D("60"), merchandiseTax: D("12"), freight: D("0") },
    issuedCurrency: "XAF",
    currency: "XAF",
    issueJournalEntryId: "cogs-journal",
    journalEntryId: "sales-journal",
    fiscalDocumentId: "fiscal",
    receivableDocumentId: "ar",
    billingLineId: "bill-line",
    chargeReviewRequired: false,
  })
})

it("retains charged or ambiguous invoice lineage for Finance and withholds default freight amounts", async () => {
  const tx = transaction([
    [{ id: "order" }],
    [{ installed: true }],
    [{ ...bill, merchandiseOnly: false }],
    [link],
    [{ ok: false }],
  ])
  await expect(readBilledDeliveryReturnOriginInTx(tx, scope)).resolves.toMatchObject({
    chargeReviewRequired: true,
    invoiceAmounts: null,
  })
})

it("reads the actual approved freight and tax of the original invoice line", async () => {
  const amounts = {
    merchandiseNet: D("66.66"),
    merchandiseTax: D("12.83"),
    discount: D("0"),
    freight: D("3.34"),
    freightTax: D("0.64"),
  }
  const tx = transaction([
    [{ id: "order" }],
    [{ installed: true }],
    [{ ...bill, merchandiseOnly: false }],
    [link],
    [{ ok: true }],
    [amounts],
  ])
  await expect(readBilledDeliveryReturnOriginInTx(tx, scope)).resolves.toMatchObject({
    invoiceAmounts: amounts,
    chargeReviewRequired: false,
  })
})

it("requires matching issued cost, accepted quantity and immutable invoice-line linkage", async () => {
  for (const evidence of [
    [],
    [{ ...link, acceptedCost: D("1") }],
    [{ ...link, acceptedQuantity: D("2") }],
    [{ ...link, shipmentLineId: "other" }],
  ]) {
    const tx = transaction([[{ id: "order" }], [{ installed: true }], [bill], evidence])
    await expect(readBilledDeliveryReturnOriginInTx(tx, scope)).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    })
  }
  const tx = transaction([[{ id: "order" }], [{ installed: true }], [{ ...bill, issuedCurrency: null }]])
  await expect(readBilledDeliveryReturnOriginInTx(tx, scope)).rejects.toMatchObject({
    code: "REVIEW_REQUIRED",
  })
})
