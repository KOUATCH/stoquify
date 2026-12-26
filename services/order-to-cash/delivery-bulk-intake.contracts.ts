import { z } from "zod"

export const DELIVERY_BULK_HEADER = "order_reference\tcustomer_code\tsku\tunit\tquantity"
export const MAX_DELIVERY_BULK_BYTES = 32 * 1024
export const MAX_DELIVERY_BULK_ROWS = 200
export const MAX_DELIVERY_BULK_ORDERS = 40

const exclusion = z.object({ line: z.number().int().min(2).max(MAX_DELIVERY_BULK_BYTES), reason: z.string().trim().min(3).max(200) }).strict()
const exclusions = z.array(exclusion).max(MAX_DELIVERY_BULK_ROWS).refine(rows =>
  new Set(rows.map(row => row.line)).size === rows.length, "Review each excluded line once.")

export const deliveryBulkInput = z.object({
  locationId: z.string().trim().min(1).max(191),
  text: z.string().min(1).max(MAX_DELIVERY_BULK_BYTES),
  exclusions: exclusions.optional(),
}).strict()

export const deliveryBulkDraftInput = deliveryBulkInput.extend({
  commandId: z.string().uuid(),
  reference: z.string().refine(value => identifier(value, 100)),
  customerCode: z.string().refine(value => identifier(value, 100)),
  expectedPriceRevision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export const deliveryBulkRecoveryInput = deliveryBulkDraftInput.pick({ locationId: true, commandId: true })

export type DeliveryBulkExclusion = z.infer<typeof exclusion>
export type DeliveryBulkDraftInput = z.infer<typeof deliveryBulkDraftInput>
export type DeliveryBulkRecoveryInput = z.infer<typeof deliveryBulkRecoveryInput>
export type DeliveryBulkDraftResult = { orderId: string; orderNumber: string; replayed: boolean }

export type DeliveryBulkIssue = "FORMAT" | "QUANTITY" | "CUSTOMER" | "ITEM" | "UNIT" | "DUPLICATE_ITEM" | "UNASSIGNED_ROW"

export type DeliveryBulkRow = {
  line: number
  reference: string
  customerCode: string
  sku: string
  unit: string
  quantity: string
  issues: DeliveryBulkIssue[]
}

export type DeliveryBulkPreview = {
  currency: string
  locationId: string
  draftCreationEnabled?: boolean
  unassigned: DeliveryBulkRow[]
  orders: {
    reference: string
    customerCode: string
    customerName: string | null
    ready: boolean
    priceRevision: string | null
    rows: (DeliveryBulkRow & { itemId?: string; unitPrice?: string; taxRate?: string; exclusionReason?: string })[]
  }[]
}

export class DeliveryBulkFormatError extends Error {}

function identifier(value: string, max: number) {
  return value.length > 0 && value.length <= max && ![...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

export function parseDeliveryBulkTable(text: string): DeliveryBulkRow[] {
  if (new TextEncoder().encode(text).length > MAX_DELIVERY_BULK_BYTES) throw new DeliveryBulkFormatError("Table exceeds the byte limit.")
  const [header, ...lines] = text.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (header !== DELIVERY_BULK_HEADER) throw new DeliveryBulkFormatError("Use the required order table header.")
  const rows = lines.flatMap((raw, index): DeliveryBulkRow[] => {
    if (!raw.trim()) return []
    const cells = raw.split("\t").map(value => value.trim())
    const [reference = "", customerCode = "", sku = "", unit = "", quantity = ""] = cells
    const issues: DeliveryBulkIssue[] = []
    if (cells.length !== 5 || !identifier(reference, 100) || !identifier(customerCode, 100) || !identifier(sku, 100) || !identifier(unit, 32)) issues.push("FORMAT")
    if (!/^\d{1,9}(?:\.\d{1,3})?$/.test(quantity) || Number(quantity) <= 0) issues.push("QUANTITY")
    if (!identifier(reference, 100) || !identifier(customerCode, 100)) issues.push("UNASSIGNED_ROW")
    return [{ line: index + 2, reference, customerCode, sku, unit, quantity, issues }]
  })
  if (!rows.length || rows.length > MAX_DELIVERY_BULK_ROWS) throw new DeliveryBulkFormatError("Paste between one and 200 order lines.")
  const groups = new Set(rows.filter(row => !row.issues.includes("UNASSIGNED_ROW")).map(row => deliveryBulkGroupKey(row)))
  if (groups.size > MAX_DELIVERY_BULK_ORDERS) throw new DeliveryBulkFormatError("Paste at most 40 orders per table.")
  return rows
}

export function deliveryBulkGroupKey(row: Pick<DeliveryBulkRow, "reference" | "customerCode">) {
  return JSON.stringify([row.customerCode, row.reference])
}

export function groupDeliveryBulkRows(rows: DeliveryBulkRow[]) {
  const groups = new Map<string, DeliveryBulkRow[]>()
  const unassigned = []
  for (const row of rows) {
    if (row.issues.includes("UNASSIGNED_ROW")) { unassigned.push(row); continue }
    const key = deliveryBulkGroupKey(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return { groups: [...groups.values()], unassigned }
}
