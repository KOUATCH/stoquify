import { renderTradeQuotePdf } from "../trade-quote-pdf"
import type { PublishedQuote } from "../trade-quote-publication.types"

const quote: PublishedQuote = {
  merchantName: "Littoral Distribution", customerName: "Épicerie du Centre", branchName: "Douala Akwa",
  currency: "XAF", quoteId: "Q-2026-017", version: 3, timezone: "Africa/Douala",
  issuedAt: "2026-12-26T07:00:00.000Z", expiresAt: "2026-12-28T22:30:00.000Z",
  subtotal: "79664.57", tax: "15335.43", total: "95000.00",
  lines: [{
    sku: "SL-12", nameEn: "Liquid soap", nameFr: "Savon liquide", unitSymbol: "ctn",
    quantity: "10.000", unitPrice: "9500.00", taxInclusive: true, taxRate: "19.250",
    net: "79664.57", tax: "15335.43", total: "95000.00",
  }],
}
const read = (record: PublishedQuote, locale: "en" | "fr") =>
  Buffer.from(renderTradeQuotePdf(record, locale)).toString("latin1")

it.each([
  ["en", "Liquid soap", "NON-FISCAL", "9,500.00", "79,664.57", "15,335.43", "95,000.00"],
  ["fr", "Savon liquide", "NON FISCAL", "9 500,00", "79 664,57", "15 335,43", "95 000,00"],
] as const)("renders the public %s terms in branch time with no private fields", (lang, product, notice, price, net, tax, total) => {
  const record = { ...quote, proof: "hidden-proof", lines: [{ ...quote.lines[0], costPrice: "private-cost" }] }
  const pdf = read(record, lang)
  for (const s of ["%PDF-", "/Lang (" + lang + ")", "Q-2026-017", "V3", "Épicerie du Centre", "SL-12",
    "08:00", "23:30", "Africa/Douala", product, notice, price, net, tax, total]) expect(pdf).toContain(s)
  expect(pdf).not.toMatch(/hidden-proof|private-cost|\/URI|\/JavaScript/)
  expect(pdf === read(quote, lang)).toBe(true)
})

it("keeps the approved monetary strings and the tax basis on each line", () => {
  const pdf = read({ ...quote, lines: [{ ...quote.lines[0], unitPrice: "10.10", quantity: "1.500",
    taxRate: "10", taxInclusive: false, net: "15.15", tax: "1.52", total: "16.67" }],
    subtotal: "15.15", tax: "1.52", total: "16.67" }, "en")
  for (const value of ["1.500", "10.10", "15.15", "1.52", "16.67", "excl."]) expect(pdf).toContain(value)
})

it("keeps all digits of large monetary amounts together on a single line", () => {
  const total = "999999999999.00"
  const record = { ...quote, lines: [{ ...quote.lines[0], quantity: "100.000", unitPrice: "9999999999.99",
    taxRate: "0", net: total, tax: "0.00", total }], subtotal: total, tax: "0.00", total }
  expect(read(record, "fr").split("999 999 999 999,00")).toHaveLength(5)
  expect(read(record, "en").split("999,999,999,999.00")).toHaveLength(5)
})

it("repeats the reference, current-version warning and non-fiscal notice across pages", () => {
  const lines = Array.from({ length: 60 }, (_, n) => ({ ...quote.lines[0], sku: "BOX-" + n, nameFr: null }))
  const pdf = read({ ...quote, lines, subtotal: "4779874.20", tax: "920125.80", total: "5700000.00" }, "fr")
  const pages = pdf.match(/\/Type \/Page\b/g)!.length
  expect(pages).toBeGreaterThan(1)
  for (const text of ["NON FISCAL", "Q-2026-017", "version en vigueur"]) expect(pdf.split(text).length - 1).toBeGreaterThanOrEqual(pages)
  expect(pdf).toContain("Liquid soap")
  expect(pdf).toContain("BOX-59")
  expect(pdf).toContain("5 700 000,00")
})

it("refuses unrenderable terms instead of silently corrupting the printed identity", () => {
  expect(() => read({ ...quote, customerName: "Buyer\nFAKE HEADER" }, "en")).toThrow()
  expect(() => read({ ...quote, customerName: "Testing \u{1F4B0}" }, "fr")).toThrow()
})

it.each(["en", "fr"] as const)("tags each %s term once in reading order across pages", locale => {
  const lines = Array.from({ length: 60 }, (_, n) => ({ ...quote.lines[0], sku: "BOX-" + n }))
  const pdf = read({ ...quote, lines, subtotal: "4779874.20", tax: "920125.80", total: "5700000.00" }, locale)
  expect(pdf).toContain("/MarkInfo <</Marked true>>")
  expect(pdf).toContain("/Type /StructTreeRoot")
  expect(pdf).toContain("/DisplayDocTitle true")
  expect(pdf.match(/\/S \/H1\b/g)).toHaveLength(1)
  expect(pdf.match(/\/S \/Table\b/g)).toHaveLength(1)
  expect(pdf.match(/\/S \/TR\b/g)).toHaveLength(61)
  expect(pdf.match(/\/S \/TH\b/g)).toHaveLength(6)
  expect(pdf.match(/\/Scope \/Column/g)).toHaveLength(6)
  expect(pdf.match(/\/S \/TD\b/g)).toHaveLength(360)
  const streams = [...pdf.matchAll(/\nstream\n([\s\S]*?)\nendstream/g)].map(match => match[1])
  expect(streams.length).toBeGreaterThan(1)
  streams.forEach((page, index) => {
    expect(pdf).toContain("/StructParents " + index + " /Tabs /S")
    const ids = [...page.matchAll(/\/MCID (\d+)/g)].map(match => Number(match[1]))
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, n) => n))
    expect(page.match(/\bEMC\b/g)).toHaveLength(page.match(/\b(BDC|BMC)\b/g)!.length)
  })
  expect(pdf).toContain(locale === "fr" ? "( 19,250 %)" : "( 19.250 %)")
  const last = streams.at(-1)!
  const pairs = locale === "fr" ? ["TOTAL HT", "4 779 874,20", "TAXE", "920 125,80", "TOTAL TTC", "5 700 000,00 XAF"]
    : ["NET AMOUNT", "4,779,874.20", "TAX", "920,125.80", "TOTAL", "5,700,000.00 XAF"]
  let index = -1
  for (const [part, value] of pairs.entries()) {
    index = last.indexOf("(" + value + (part % 2 ? ")" : " )"), index + 1)
    expect(index).toBeGreaterThan(-1)
  }
})

it("encodes wrapped item text as a single safe Unicode cell", () => {
  const nameEn = "Café (family) /P <special> \\ large packaging"
  const pdf = read({ ...quote, lines: [{ ...quote.lines[0], nameEn }] }, "en")
  const actual = Buffer.from(nameEn + " SL-12", "utf16le").swap16().toString("hex")
  expect(pdf).toContain("/ActualText <FEFF" + actual + ">")
})

it.each(["en", "fr"] as const)("refuses a single %s row that would repeat amounts across pages", locale => {
  const name = "Extended product description ".repeat(180)
  const lines = [{ ...quote.lines[0], nameEn: name, nameFr: name }]
  expect(() => read({ ...quote, lines }, locale)).toThrow("Quotation line too long")
})
