import { jsPDF } from "jspdf"
import { extractInvoiceCapture } from "../invoice-capture-parser"

function pdf() {
  const document = new jsPDF({ unit: "pt", format: "letter", compress: true })
  document.setFontSize(9)
  return document
}

function textRows(document: jsPDF, rows: string[], start: number) {
  rows.forEach((text, index) => document.text(text, 36, start + 16 * index))
}

function tableRow(document: jsPDF, y: number, columns: string[]) {
  const x = [36, 106, 246, 302, 370, 455, 510, 560]
  columns.forEach((cell, index) => document.text(cell, x[index], y))
}

function layoutA(extraHeader: string[] = []) {
  const document = pdf()
  textRows(document, [
    "STOQUIFY QUALIFICATION INVOICE A",
    "INVOICE NUMBER: INV-A01",
    "SUPPLIER REGISTRATION: SUP-A-123",
    "INVOICE DATE: 2026-11-03",
    "DUE DATE: 2026-11-17",
    "CURRENCY: XAF",
    "PURCHASE ORDER: PO-123",
    ...extraHeader,
  ], 36)
  tableRow(document, 205, ["ITEM", "DESCRIPTION", "QUANTITY", "UNIT COST", "TAX %", "TAX AMOUNT"])
  tableRow(document, 225, ["A-100", "Packing tape", "4", "100", "10", "40"])
  textRows(document, ["SUBTOTAL: 400", "TAX: 40", "TOTAL: 440"], 260)
  return new Uint8Array(document.output("arraybuffer"))
}

function layoutB() {
  const document = pdf()
  textRows(document, [
    "STOQUIFY QUALIFICATION FACTURE B",
    "IDENTIFIANT FOURNISSEUR: SUP-B-456",
    "FACTURE NO: FAC-B02",
    "DEVISE: XAF",
    "DATE FACTURE: 03/11/2026",
    "DATE ECHEANCE: 17/11/2026",
    "COMMANDE: BON-456",
  ], 36)
  tableRow(document, 205, ["ARTICLE", "DESIGNATION", "UNITE", "QTE", "PRIX UNITAIRE", "REMISE", "PORT", "TVA %"])
  tableRow(document, 225, ["B-200", "Cartons", "BOX", "2,500", "95,00", "7,50", "5,00", "19,25"])
  textRows(document, ["TOTAL HT: 235,00", "TVA: 45,24", "TOTAL TTC: 280,24"], 260)
  return new Uint8Array(document.output("arraybuffer"))
}

describe("invoice PDF extraction qualification", () => {
  it("reads an English born-digital invoice with stable field provenance", async () => {
    const capture = await extractInvoiceCapture(layoutA(), "layout-a")
    expect(capture.warnings).toEqual([])
    expect(capture.header).toMatchObject({
      invoiceNumber: "INV-A01", supplierReference: "SUP-A-123", invoiceDate: "2026-11-03", dueDate: "2026-11-17",
      currency: "XAF", poReference: "PO-123", subtotal: "400", tax: "40", total: "440",
      sources: { supplierReference: { page: 1, source: "SUP-A-123" }, invoiceDate: { page: 1, source: "2026-11-03" } },
    })
    expect(capture.lines).toHaveLength(1)
    expect(capture.lines[0]).toMatchObject({
      supplierItemCode: "A-100", description: "Packing tape", quantity: "4", unitCost: "100", taxRate: "10", taxAmount: "40",
      sources: { quantity: { page: 1, source: "4" } },
    })
  }, 30_000)

  it("reads the second layout with localized values and a different line schema", async () => {
    const capture = await extractInvoiceCapture(layoutB(), "layout-b")
    expect(capture.warnings).toEqual([])
    expect(capture.header).toMatchObject({
      invoiceNumber: "FAC-B02", supplierReference: "SUP-B-456", invoiceDate: "2026-11-03", total: "280.24",
      sources: { invoiceDate: { page: 1, source: "03/11/2026" }, total: { page: 1, source: "280,24" } },
    })
    expect(capture.lines[0]).toMatchObject({
      supplierItemCode: "B-200", description: "Cartons", unit: "BOX", quantity: "2.500", unitCost: "95.00", taxRate: "19.25",
      discount: "7.50", freight: "5.00", sources: { unit: { page: 1, source: "BOX" }, quantity: { page: 1, source: "2,500" } },
    })
  }, 30_000)

  it("routes unqualified layouts and blank PDFs to manual review", async () => {
    await expect(extractInvoiceCapture(layoutA(), "layout-b")).resolves.toEqual({
      header: { sources: {} }, lines: [], warnings: ["UNSUPPORTED_LAYOUT"],
    })
    await expect(extractInvoiceCapture(new Uint8Array(pdf().output("arraybuffer")), "layout-a")).resolves.toMatchObject({
      lines: [], warnings: ["NO_TEXT"],
    })
  }, 55_000)

  it("omits contradictory fields instead of guessing", async () => {
    const capture = await extractInvoiceCapture(layoutA(["INVOICE NUMBER: INV-A99", "INVOICE NUMBER: INV-A01"]), "layout-a")
    expect(capture.header.invoiceNumber).toBeUndefined()
    expect(capture.header.sources.invoiceNumber).toBeUndefined()
    expect(capture.warnings).toEqual(["CONFLICTING_FIELD", "INCOMPLETE_HEADER"])
  }, 30_000)

  it("rejects non-PDF input and enforces input and page limits", async () => {
    const document = pdf()
    for (let page = 2; page <= 11; page += 1) document.addPage()
    await expect(extractInvoiceCapture(new Uint8Array(document.output("arraybuffer")), "layout-a")).resolves.toMatchObject({
      warnings: ["DOCUMENT_LIMIT_EXCEEDED"],
    })
    await expect(extractInvoiceCapture(new Uint8Array(5 * 1024 * 1024 + 1), "layout-a")).resolves.toMatchObject({
      warnings: ["DOCUMENT_LIMIT_EXCEEDED"],
    })
    await expect(extractInvoiceCapture(Buffer.from("not a PDF"), "layout-a")).resolves.toMatchObject({ warnings: ["PDF_UNREADABLE"] })
  }, 30_000)
})
