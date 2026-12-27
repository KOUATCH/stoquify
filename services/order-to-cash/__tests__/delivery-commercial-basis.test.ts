import { Prisma } from "@prisma/client"
import { allocateDeliveryCommercialSlice, quoteDeliveryReturn } from "../delivery-commercial-basis"

const terms = {
  merchandiseNet: "199.99",
  merchandiseTax: "38.50",
  discount: "10.01",
  freight: "10.03",
  freightTax: "1.93",
}
const components = ["merchandiseNet", "merchandiseTax", "discount", "freight", "freightTax"] as const
const origins = [
  { shipmentLineId: "original-b", acceptedQuantity: "1", acceptedCost: "93.37", serialNumber: "S2" },
  { shipmentLineId: "original-a", acceptedQuantity: "2", acceptedCost: "202.61", serialNumber: null },
]
const returned = {
  billedQuantity: "3",
  invoiceAmounts: terms,
  acceptedOrigins: origins,
  shipmentLineId: "original-b",
  previouslyReturned: "0",
  quantity: "1",
  freightDecision: "CREDIT_ORIGINAL_SHARE" as const,
}

describe("approved delivery charge and posted return amounts", () => {
  it("conserves the exact approved merchandise, discount, tax, freight and freight tax over partial deliveries", () => {
    const first = allocateDeliveryCommercialSlice(terms, "3", "0", "1")
    const last = allocateDeliveryCommercialSlice(terms, "3", "1", "2")
    expect([first.total.toFixed(2), last.total.toFixed(2)]).toEqual(["83.47", "166.98"])
    for (const key of components) expect(first[key].plus(last[key]).toFixed(2)).toBe(terms[key])
    expect(first.total.plus(last.total).toFixed(2)).toBe("250.45")
  })

  it("puts the residual on its own ordered units even when a backorder closes in separate increments", () => {
    const values = ["0", "1", "2"].map((used) => allocateDeliveryCommercialSlice(terms, "3", used, "1"))
    expect(values.map((v) => v.freight.toFixed(2))).toEqual(["3.34", "3.35", "3.34"])
    expect(values.map((v) => v.freightTax.toFixed(2))).toEqual(["0.64", "0.65", "0.64"])
  })

  it("credits the physical source's original cost independently of its share of the billed merchandise", () => {
    const x = quoteDeliveryReturn(returned)
    expect(x.stockCost.toFixed(2)).toBe("93.37")
    expect(x.total.toFixed(2)).toBe("83.47")
    expect(quoteDeliveryReturn({ ...returned, acceptedOrigins: [...origins].reverse() })).toEqual(x)
    const a = [0, 1].map((n) =>
      quoteDeliveryReturn({ ...returned, shipmentLineId: "original-a", previouslyReturned: String(n) }),
    )
    expect(a.map((v) => v.stockCost.toFixed(2))).toEqual(["101.31", "101.30"])
    for (const key of components) expect(a[0][key].plus(a[1][key]).plus(x[key]).toFixed(2)).toBe(terms[key])
  })

  it("requires an explicit freight decision and removes both retained freight and its tax", () => {
    expect(() => quoteDeliveryReturn({ ...returned, freightDecision: null })).toThrow(/Finance must decide/)
    const x = quoteDeliveryReturn({ ...returned, freightDecision: "RETAIN_ORIGINAL_CHARGE" })
    expect([x.freight, x.freightTax, x.total].map((v) => v.toFixed(2))).toEqual(["0.00", "0.00", "79.49"])
    expect(
      quoteDeliveryReturn({
        ...returned,
        freightDecision: null,
        invoiceAmounts: { ...terms, freight: "0", freightTax: "0" },
      }).total.eq(x.total),
    ).toBe(true)
  })

  it("rejects duplicate, fractional serial, excess, and incomplete origin quantities", () => {
    expect(() => quoteDeliveryReturn({ ...returned, acceptedOrigins: [...origins, origins[0]] })).toThrow(
      /duplicated/,
    )
    expect(() =>
      quoteDeliveryReturn({
        ...returned,
        acceptedOrigins: [origins[0], { ...origins[0], shipmentLineId: "other" }],
      }),
    ).toThrow(/same serial/)
    expect(() => quoteDeliveryReturn({ ...returned, quantity: "0.5" })).toThrow(/complete unit/)
    expect(() => quoteDeliveryReturn({ ...returned, previouslyReturned: "1" })).toThrow(/remaining/)
    expect(() => quoteDeliveryReturn({ ...returned, billedQuantity: "4" })).toThrow(/reconcile/)
    expect(() => quoteDeliveryReturn({ ...returned, shipmentLineId: "refused-or-another-invoice" })).toThrow(
      /accepted physical/,
    )
  })

  it("supports exact database decimal limits and positive fractional nonserial quantities", () => {
    const huge = { ...terms, freight: "999999999999.99" }
    const first = allocateDeliveryCommercialSlice(huge, "999999999.999", "0", "999999999.998")
    const last = allocateDeliveryCommercialSlice(huge, "999999999.999", "999999999.998", "0.001")
    expect(first.freight.plus(last.freight).eq(new Prisma.Decimal(huge.freight))).toBe(true)
    expect(last.freight.toFixed(2)).toBe("1.00")
    expect(() => allocateDeliveryCommercialSlice({ ...terms, freightTax: "1.234" }, "3", "0", "1")).toThrow(
      /precision/,
    )
    expect(() => allocateDeliveryCommercialSlice({ ...terms, freight: "-1" }, "3", "0", "1")).toThrow(
      /negative/,
    )
    expect(() => allocateDeliveryCommercialSlice(terms, "3", "0", "0.0001")).toThrow(/precision/)
    expect(() => allocateDeliveryCommercialSlice(terms, "3", "0", "0")).toThrow(/positive/)
  })
})
