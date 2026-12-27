export type InvoiceCaptureLayout = "layout-a" | "layout-b"

export type InvoiceCaptureSource = { page: number; source: string }

type HeaderField = "invoiceNumber" | "invoiceDate" | "dueDate" | "currency" | "supplierReference" | "poReference" | "subtotal" | "tax" | "total"
type LineField = "supplierItemCode" | "description" | "unit" | "quantity" | "unitCost" | "taxRate" | "taxAmount" | "discount" | "freight"

export type InvoiceCaptureHeader = Partial<Record<HeaderField, string>> & {
  sources: Partial<Record<HeaderField, InvoiceCaptureSource>>
}

type OptionalLineField = "unit" | "taxAmount" | "discount" | "freight"

export type InvoiceCaptureExtractedLine = Record<Exclude<LineField, OptionalLineField>, string> &
  Partial<Record<OptionalLineField, string>> & {
    sources: Partial<Record<LineField, InvoiceCaptureSource>>
  }

export type InvoiceCaptureWarning =
  | "PDF_UNREADABLE" | "DOCUMENT_LIMIT_EXCEEDED" | "NO_TEXT" | "UNSUPPORTED_LAYOUT"
  | "INCOMPLETE_HEADER" | "INVALID_FIELD" | "CONFLICTING_FIELD" | "UNPARSED_LINE" | "NO_LINES"

export type InvoiceCaptureExtraction = {
  header: InvoiceCaptureHeader
  lines: InvoiceCaptureExtractedLine[]
  warnings: InvoiceCaptureWarning[]
}

export type InvoiceCapturePdfRow = { page: number; columns: string[] }

type Template = {
  marker: string
  decimalSeparator: "." | ","
  fields: Partial<Record<string, HeaderField>>
  tableHeader: string[]
  tableFields: LineField[]
}

const templates: Record<InvoiceCaptureLayout, Template> = {
  "layout-a": {
    marker: "STOQUIFY QUALIFICATION INVOICE A",
    decimalSeparator: ".",
    fields: {
      "INVOICE NUMBER": "invoiceNumber", "INVOICE DATE": "invoiceDate", "DUE DATE": "dueDate",
      CURRENCY: "currency", "SUPPLIER REGISTRATION": "supplierReference", "PURCHASE ORDER": "poReference",
      SUBTOTAL: "subtotal", TAX: "tax", TOTAL: "total",
    },
    tableHeader: ["ITEM", "DESCRIPTION", "QUANTITY", "UNIT COST", "TAX %", "TAX AMOUNT"],
    tableFields: ["supplierItemCode", "description", "quantity", "unitCost", "taxRate", "taxAmount"],
  },
  "layout-b": {
    marker: "STOQUIFY QUALIFICATION FACTURE B",
    decimalSeparator: ",",
    fields: {
      "FACTURE NO": "invoiceNumber", "DATE FACTURE": "invoiceDate", "DATE ECHEANCE": "dueDate",
      DEVISE: "currency", "IDENTIFIANT FOURNISSEUR": "supplierReference", COMMANDE: "poReference",
      "TOTAL HT": "subtotal", TVA: "tax", "TOTAL TTC": "total",
    },
    tableHeader: ["ARTICLE", "DESIGNATION", "UNITE", "QTE", "PRIX UNITAIRE", "REMISE", "PORT", "TVA %"],
    tableFields: ["supplierItemCode", "description", "unit", "quantity", "unitCost", "discount", "freight", "taxRate"],
  },
}

export function emptyInvoiceCaptureExtraction(warning: InvoiceCaptureWarning): InvoiceCaptureExtraction {
  return { header: { sources: {} }, lines: [], warnings: [warning] }
}

function decimal(value: string, separator: Template["decimalSeparator"], maxPlaces: number): string | undefined {
  const [whole, fraction, extra] = value.split(separator)
  if (!/^\d{1,12}$/.test(whole) || extra !== undefined ||
      (fraction !== undefined && (!/^\d+$/.test(fraction) || fraction.length > maxPlaces))) return undefined
  return fraction === undefined ? whole : `${whole}.${fraction}`
}

function date(value: string, layout: InvoiceCaptureLayout): string | undefined {
  const parts = layout === "layout-a" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  if (!parts) return undefined
  const iso = layout === "layout-a" ? value : `${parts[3]}-${parts[2]}-${parts[1]}`
  const parsed = new Date(`${iso}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : undefined
}

function headerValue(field: HeaderField, value: string, layout: InvoiceCaptureLayout, template: Template): string | undefined {
  switch (field) {
    case "invoiceDate":
    case "dueDate": return date(value, layout)
    case "currency": return /^[A-Z]{3}$/.test(value) ? value : undefined
    case "supplierReference":
    case "poReference":
    case "invoiceNumber": return /^[A-Za-z0-9][A-Za-z0-9./_-]{0,79}$/.test(value) ? value : undefined
    case "subtotal":
    case "tax":
    case "total": return decimal(value, template.decimalSeparator, 2)
  }
}

function lineValue(field: LineField, value: string, separator: Template["decimalSeparator"]): string | undefined {
  if (field === "supplierItemCode") return /^[A-Za-z0-9][A-Za-z0-9./_-]{0,79}$/.test(value) ? value : undefined
  if (field === "unit") return /^[A-Za-z][A-Za-z0-9-]{0,23}$/.test(value) ? value : undefined
  if (field === "description") return value.length > 0 && value.length <= 240 ? value : undefined
  const normalized = decimal(value, separator, field === "quantity" || field === "taxRate" ? 3 : 2)
  if (!normalized || (field === "quantity" && Number(normalized) === 0) || (field === "taxRate" && Number(normalized) > 100)) return undefined
  return normalized
}

function parseLine(row: InvoiceCapturePdfRow, template: Template): InvoiceCaptureExtractedLine | undefined {
  if (row.columns.length !== template.tableFields.length) return undefined
  const values: Partial<Record<LineField, string>> = {}
  const sources: InvoiceCaptureExtractedLine["sources"] = {}
  for (const [index, field] of template.tableFields.entries()) {
    const source = row.columns[index]
    const parsed = lineValue(field, source, template.decimalSeparator)
    if (parsed === undefined) return undefined
    values[field] = parsed
    sources[field] = { page: row.page, source }
  }
  const { supplierItemCode, description, quantity, unitCost, taxRate } = values
  if (!supplierItemCode || !description || !quantity || !unitCost || !taxRate) return undefined
  return { ...values, supplierItemCode, description, quantity, unitCost, taxRate, sources }
}

export function interpretInvoiceCaptureRows(rows: InvoiceCapturePdfRow[], layout: InvoiceCaptureLayout): InvoiceCaptureExtraction {
  const template = templates[layout]
  if (!rows.length) return emptyInvoiceCaptureExtraction("NO_TEXT")
  if (!template || rows[0].columns.length !== 1 || rows[0].columns[0] !== template.marker) {
    return emptyInvoiceCaptureExtraction("UNSUPPORTED_LAYOUT")
  }

  const header: InvoiceCaptureHeader = { sources: {} }
  const lines: InvoiceCaptureExtractedLine[] = []
  const warnings = new Set<InvoiceCaptureWarning>()
  const conflicts = new Set<HeaderField>()
  let inTable = false
  for (const row of rows.slice(1)) {
    const text = row.columns.join(" ")
    if (text === template.tableHeader.join(" ")) {
      inTable = true
      continue
    }
    const label = /^([A-Z][A-Z ]+):\s+(.+)$/.exec(text)
    const field = label && Object.hasOwn(template.fields, label[1]) ? template.fields[label[1]] : undefined
    if (field && label) {
      inTable = false
      const source = label[2]
      const value = headerValue(field, source, layout, template)
      if (value === undefined) {
        warnings.add("INVALID_FIELD")
      } else if (header[field] !== undefined && header[field] !== value) {
        conflicts.add(field)
        delete header[field]
        delete header.sources[field]
        warnings.add("CONFLICTING_FIELD")
      } else if (!conflicts.has(field) && header[field] === undefined) {
        header[field] = value
        header.sources[field] = { page: row.page, source }
      }
    } else if (inTable) {
      const line = parseLine(row, template)
      if (line) lines.push(line)
      else warnings.add("UNPARSED_LINE")
    }
  }
  if (header.dueDate && header.invoiceDate && header.dueDate < header.invoiceDate) {
    delete header.dueDate
    delete header.sources.dueDate
    warnings.add("INVALID_FIELD")
  }
  if (!header.invoiceNumber || !header.invoiceDate || !header.currency || !header.supplierReference || !header.total) {
    warnings.add("INCOMPLETE_HEADER")
  }
  if (!lines.length) warnings.add("NO_LINES")
  return { header, lines, warnings: [...warnings] }
}
