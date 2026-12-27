import "server-only"
import { z } from "zod"

export const INVOICE_CAPTURE_MAX_BYTES = 5 * 1024 * 1024
export const INVOICE_CAPTURE_PATH = "/api/purchasing/invoice-captures"

const pilotSchema = z.object({
  organizationId: z.string().min(1).max(128),
  supplierId: z.string().min(1).max(128),
  supplierReference: z.string().trim().min(1).max(120),
  layout: z.enum(["layout-a", "layout-b"]),
}).strict()

export function invoiceCaptureOrigin() {
  try {
    const url = new URL(process.env.NEXT_PUBLIC_BASE_URL || process.env.NEXTAUTH_URL || "")
    if (url.username || url.password) return null
    if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url.origin
  } catch { /* A missing or invalid origin disables intake. */ }
  return null
}

function pilots() {
  if (process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED !== "true" || !invoiceCaptureOrigin()) return []
  try {
    const result = z.array(pilotSchema).min(1).max(2).safeParse(JSON.parse(process.env.STOQUIFY_AP_INVOICE_CAPTURE_PILOTS ?? "[]"))
    if (!result.success) return []
    const unique = new Set(result.data.map(pilot => JSON.stringify([pilot.organizationId, pilot.supplierId])))
    return unique.size === result.data.length ? result.data : []
  } catch { return [] }
}

export function invoiceCaptureEnabledForOrganization(organizationId: string) {
  return pilots().some(pilot => pilot.organizationId === organizationId)
}

export function invoiceCapturePilot(organizationId: string, supplierId: string) {
  return pilots().find(pilot => pilot.organizationId === organizationId && pilot.supplierId === supplierId)
}
