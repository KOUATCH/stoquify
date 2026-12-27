import { Prisma } from "@prisma/client"
import { quoteDraftLine, requireAvailableQuoteStock, quoteConversionEnabled } from "../trade-quote-conversion.service"

jest.mock("@/prisma/db", () => ({ db: {} }))

const line = {
  itemId: "item", quantity: "10.000", unitPrice: "9500.00", taxRate: "19.250",
  tax: "15335.43", net: "79664.57", total: "95000.00", taxInclusive: true,
}

it("keeps the accepted gross unit price, with tax already included in the line", () => {
  const result = quoteDraftLine(line)
  expect(result.unitPrice.toFixed(2)).toBe("9500.00")
  expect(result.taxAmount.toFixed(2)).toBe("15335.43")
  expect(result.lineTotal.toFixed(2)).toBe("95000.00")
  expect(result.lineTotal.minus(result.taxAmount).toFixed(2)).toBe("79664.57")
})

it("keeps exclusive tax and line rounding without repricing", () => {
  const result = quoteDraftLine({ ...line, quantity: "1.5", unitPrice: "10.10", taxRate: "10",
    tax: "1.52", net: "15.15", total: "16.67", taxInclusive: false })
  expect(result.lineTotal.toFixed(2)).toBe("16.67")
})

it.each([{ net: "79664.56" }, { tax: "1.00" }, { total: "95000.01" }, { taxInclusive: false }])(
  "rejects a mismatched commercial basis %j", change => {
    expect(() => quoteDraftLine({ ...line, ...change })).toThrow()
  })

const d = (value: number) => new Prisma.Decimal(value)
const level = { itemId: "item", quantityOnHand: d(12), quantityReserved: d(2), quantityAvailable: d(10), claimed: d(2) }

it("counts reserved units once, permits exact availability and rejects short or inconsistent stock", () => {
  expect(() => requireAvailableQuoteStock([line], [level])).not.toThrow()
  for (const levels of [[], [{ ...level, claimed: d(1) }], [{ ...level, quantityOnHand: d(11) }],
    [{ ...level, quantityOnHand: d(11), quantityAvailable: d(9) }], [{ ...level, itemId: "other" }]]) {
    expect(() => requireAvailableQuoteStock([line], levels)).toThrow()
  }
})

it("requires explicit activation and respects the delivery stop", () => {
  const env = process.env
  try {
    process.env = { ...env, STOQUIFY_TRANSFORMATION_ENABLED: "1" }
    delete process.env.STOQUIFY_QUOTE_CONVERSION_ENABLED
    expect(quoteConversionEnabled()).toBe(false)
    process.env.STOQUIFY_QUOTE_CONVERSION_ENABLED = "1"
    process.env.TRADE_DELIVERY_NEW_RELEASES_PAUSED = "true"
    expect(quoteConversionEnabled()).toBe(false)
  } finally { process.env = env }
})
