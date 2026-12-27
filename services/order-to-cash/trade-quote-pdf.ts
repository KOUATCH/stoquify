import "server-only"
import { createHash } from "node:crypto"
import { jsPDF } from "jspdf"
import autoTable from "jspdf-autotable"
import { quotationTags } from "./trade-quote-pdf-tags"
import type { PublishedQuote } from "./trade-quote-publication.types"

// jsPDF's standard Helvetica is WinAnsi. Never truncate or silently substitute
// a customer's name or item description if it cannot be represented.
function printable(input: string) {
  const text = input.normalize("NFC").replace(/[\u00a0\u202f]/g, " ")
  if (!text.trim() || /[^\x20-\x7e\xa1-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/u.test(text))
    throw new Error("Unsupported quotation text")
  return text
}

export function renderTradeQuotePdf(document: PublishedQuote, locale: "en" | "fr"): Uint8Array {
  const fr = locale === "fr"
  const t = (en: string, french: string) => fr ? french : en
  // The publication already contains the final approved amounts. Group digits
  // without re-pricing, performing floating point conversion or rounding XAF.
  function decimal(value: string) {
    if (!/^\d{1,12}(?:\.\d{1,3})?$/.test(value)) throw new Error("Invalid quotation amount")
    const [whole, fraction] = value.split(".")
    return whole.replace(/\B(?=(\d{3})+(?!\d))/g, fr ? " " : ",") + (fraction ? (fr ? "," : ".") + fraction : "")
  }
  const date = new Intl.DateTimeFormat(fr ? "fr-FR" : "en-GB", {
    timeZone: document.timezone, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  })
  const title = t("Quotation", "Devis")
  const notice = t("NON-FISCAL QUOTATION", "DEVIS NON FISCAL")
  const reference = printable(document.quoteId) + "  /  V" + document.version
  const currency = printable(document.currency)
  const issued = printable(date.format(new Date(document.issuedAt)))
  const expires = printable(date.format(new Date(document.expiresAt)))
  const rows = document.lines.map(line => [
    printable(fr ? line.nameFr || line.nameEn : line.nameEn) + "\n" + printable(line.sku),
    decimal(line.quantity) + (line.unitSymbol ? "\n" + printable(line.unitSymbol) : ""),
    decimal(line.unitPrice) + "\n" + (line.taxInclusive ? t("incl. tax", "TTC") : t("excl. tax", "HT")),
    decimal(line.net), decimal(line.tax) + "\n" + decimal(line.taxRate) + " %", decimal(line.total),
  ])
  const doc = new jsPDF({ unit: "pt", format: "a4", putOnlyUsedFonts: true })
  const tags = quotationTags(doc)
  doc.viewerPreferences({ DisplayDocTitle: true })
  const dateStamp = new Date(document.issuedAt).toISOString().slice(0, 19).replace(/\D/g, "")
  doc.setCreationDate("D:" + dateStamp + "+00'00'")
  doc.setDocumentProperties({ title: title + " " + reference, subject: notice, creator: "Stoquify" })
  doc.setLanguage(locale)
  doc.setFileId(createHash("sha256").update(JSON.stringify([locale, reference, document.issuedAt, rows])).digest("hex").slice(0, 32))

  const width = doc.internal.pageSize.getWidth(), height = doc.internal.pageSize.getHeight()
  const left = 36, right = width - left, usable = right - left
  const ink = "#152A3F", muted = "#465F73", blue = "#2057C9", tint = "#EDF3FC"
  const style = (size: number, color = ink, bold = false) =>
    doc.setFont("helvetica", bold ? "bold" : "normal").setFontSize(size).setTextColor(color)
  const label = (text: string, x: number, y: number) => style(8, muted, true).text(text + " ", x, y)
  const wrap = (text: string, w: number): string[] => doc.splitTextToSize(printable(text), w).map((line: string) => line + " ")

  tags.begin("H1")
  style(28, ink, true).text(title, left, 62)
  tags.end()
  tags.begin("P")
  style(10, blue, true).text(notice + " ", right, 58, { align: "right" })
  style(11, muted)
  const ref = wrap(reference, usable)
  doc.text(ref, left, 84)
  tags.end()
  const detailsY = 84 + ref.length * 13 + 17
  tags.artifact()
  doc.setDrawColor("#D4DFEB").line(left, detailsY - 10, right, detailsY - 10)
  tags.end()
  const mid = left + usable * .53
  tags.begin("P")
  label(t("SELLER", "VENDEUR"), left, detailsY + 9)
  style(12, ink, true)
  const seller = wrap(document.merchantName, usable * .48), customer = wrap(document.customerName, usable * .47)
  doc.text(seller, left, detailsY + 27)
  style(10, muted)
  const branch = wrap(document.branchName, usable * .48)
  doc.text(branch, left, detailsY + 28 + 14 * seller.length)
  tags.end()
  tags.begin("P")
  label(t("PREPARED FOR", "CLIENT"), mid, detailsY + 9)
  style(12, ink, true).text(customer, mid, detailsY + 27)
  tags.end()
  const validityY = detailsY + 35 + Math.max(14 * seller.length + 12 * branch.length, 14 * customer.length)
  if (validityY > height - 280) throw new Error("Quotation header too long")
  tags.artifact()
  doc.setFillColor(tint).roundedRect(left, validityY, usable, 51, 5, 5, "F")
  tags.end()
  const issuedX = left + 12, expiryX = mid, currencyX = right - 68
  tags.begin("P")
  label(t("ISSUED", "ÉMIS LE"), issuedX, validityY + 17)
  style(10, ink, true).text(issued, issuedX, validityY + 35)
  tags.end()
  tags.begin("P")
  label(t("VALID UNTIL", "VALABLE JUSQU’AU"), expiryX, validityY + 17)
  style(10, ink, true).text(expires, expiryX, validityY + 35)
  tags.end()
  tags.begin("P")
  label(t("CURRENCY", "DEVISE"), currencyX, validityY + 17)
  style(10, ink, true).text(currency, currencyX, validityY + 35)
  tags.end()
  tags.begin("P")
  style(9, muted).text(t("Branch time", "Heure de l’agence") + " · " + printable(document.timezone), left, validityY + 68)
  tags.end()

  // One logical table across pages. Repeated headers remain visible for print.
  const table = tags.child("Table")
  let currentRow: ReturnType<typeof tags.child>
  autoTable(doc, {
    startY: validityY + 84, margin: { left, right: left, top: 70, bottom: 92 }, rowPageBreak: "avoid",
    head: [[t("Item / SKU", "Article / Réf."), t("Quantity", "Quantité"), t("Unit price", "Prix unitaire"),
      t("Net", "Montant HT"), t("Tax", "Taxe"), t("Total", "Total TTC")]],
    body: rows, theme: "plain",
    styles: { font: "helvetica", fontSize: 9, textColor: ink, halign: "right", valign: "middle",
      cellPadding: { top: 8, bottom: 8, left: 4, right: 4 } },
    headStyles: { fillColor: ink, textColor: "#FFFFFF", fontSize: 8 },
    alternateRowStyles: { fillColor: "#F4F7FA" },
    columnStyles: {
      0: { cellWidth: usable - 394, halign: "left" }, 1: { cellWidth: 67 }, 2: { cellWidth: 75 },
      3: { cellWidth: 84 }, 4: { cellWidth: 84 }, 5: { cellWidth: 84, fontStyle: "bold" },
    },
    willDrawCell: ({ column, cell, row, section, pageNumber }) => {
      // AutoTable copies the original raw amount to every fragment of an
      // oversized row, even where no amount is printed on the next page.
      if (row.spansMultiplePages) throw new Error("Quotation line too long")
      if (section === "head" && pageNumber > 1) return tags.artifact()
      if (column.index === 0) currentRow = tags.child("TR", table)
      const text = typeof cell.raw === "string" ? cell.raw.replace(/\n/g, " ") : cell.text.join(" ")
      // Readers that ignore ActualText may join consecutive text operators.
      // Keep the amount and its rate separate even without visual line breaks.
      if (section === "body") {
        cell.text = cell.text.map((part, i) => column.index === 0 ? part + " " : i ? " " + part : part)
      }
      tags.begin(section === "head" ? "TH" : "TD", currentRow, text)
    },
    didDrawCell: () => tags.end(),
    didParseCell: ({ column, cell, section }) => {
      if (column.index === 0) cell.styles.halign = "left"
      else if (section === "body" && typeof cell.styles.cellWidth === "number") {
        // A line break inside a large amount can change how the buyer reads it.
        const width = doc.getStringUnitWidth(cell.text[0])
        cell.styles.fontSize = Math.min(9, (cell.styles.cellWidth - 10) / width)
      }
    },
  })
  let y = (doc as jsPDF & { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 18
  if (y + 91 > height - 82) { doc.addPage(); y = 70 }
  const totalsX = right - 255
  tags.artifact()
  doc.setFillColor(tint).roundedRect(totalsX, y, 255, 90, 5, 5, "F")
  tags.end()
  tags.begin("P")
  label(t("NET AMOUNT", "TOTAL HT"), totalsX + 12, y + 19)
  style(10, ink).text(decimal(document.subtotal), right - 12, y + 19, { align: "right" })
  tags.end()
  tags.begin("P")
  label(t("TAX", "TAXE"), totalsX + 12, y + 39)
  style(10, ink).text(decimal(document.tax), right - 12, y + 39, { align: "right" })
  tags.end()
  tags.artifact()
  doc.setFillColor(blue).rect(totalsX, y + 50, 255, 40, "F")
  tags.end()
  tags.begin("P")
  style(11, "#FFFFFF", true).text(t("TOTAL ", "TOTAL TTC "), totalsX + 12, y + 74)
  style(13, "#FFFFFF", true).text(decimal(document.total) + " " + currency, right - 12, y + 75, { align: "right" })
  tags.end()

  const pages = doc.getNumberOfPages()
  for (let page = 1; page <= pages; page++) {
    doc.setPage(page)
    tags.artifact()
    doc.setFillColor(blue).rect(left, 24, usable, 3, "F")
    if (page > 1) {
      style(12, ink, true).text(notice, left, 49)
      style(9, muted).text(t("Valid until", "Valable jusqu’au") + " · " + expires + " · " + currency, right, 49, { align: "right" })
    }
    doc.setDrawColor("#D4DFEB").line(left, height - 74, right, height - 74)
    if (page === pages) {
      tags.end()
      tags.begin("P")
    }
    style(9, ink, true).text(t("This quotation is neither an invoice nor a payment receipt. ",
      "Ce devis ne vaut ni facture ni reçu de paiement. "), left, height - 58)
    style(9, muted).text(t("Check the current revision and its validity with the seller before accepting.",
      "Vérifiez la version en vigueur et sa validité auprès du vendeur avant d’accepter."), left, height - 45)
    if (page === pages) {
      tags.end()
      tags.artifact()
    }
    style(8, muted).text(wrap(reference, usable - 78), left, height - 29)
    style(9, blue, true).text(page + " / " + pages, right, height - 29, { align: "right" })
    tags.end()
  }
  return tags.output()
}
