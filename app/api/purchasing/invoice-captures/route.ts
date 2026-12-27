import { NextResponse } from "next/server"
import { requireSession } from "@/lib/security/auth-session"
import { BusinessRuleError, ForbiddenError, NotFoundError, toSafeActionError } from "@/services/_shared/action-errors"
import { INVOICE_CAPTURE_MAX_BYTES, invoiceCaptureEnabledForOrganization, invoiceCaptureOrigin } from "@/services/purchasing/invoice-capture-config"
import { authorizeInvoiceCaptureUpload, captureSupplierInvoicePdf } from "@/services/purchasing/invoice-capture-intake"
import { readInvoiceCaptureBytes } from "@/services/purchasing/invoice-capture-storage"

export const runtime = "nodejs"

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
const invalidUpload = () => new BusinessRuleError("Upload one PDF up to 5 MiB.", "INVOICE_CAPTURE_UNSUPPORTED")

export async function POST(request: Request) {
  try {
    const origin = invoiceCaptureOrigin()
    if (!origin || request.headers.get("origin") !== origin || request.headers.get("sec-fetch-site") === "cross-site") throw new ForbiddenError("Invoice capture is unavailable.")
    const { claims } = await requireSession()
    if (!invoiceCaptureEnabledForOrganization(claims.tenantId)) throw new NotFoundError("Invoice capture is unavailable.")
    const scope = { organizationId: claims.tenantId, actorId: claims.userId, sessionId: claims.sessionId, sessionToken: claims.sessionToken }
    await authorizeInvoiceCaptureUpload(scope)

    const contentType = request.headers.get("content-type") ?? ""
    const maxBodyBytes = INVOICE_CAPTURE_MAX_BYTES + 64 * 1024
    if (!/^multipart\/form-data\s*;/i.test(contentType) || Number(request.headers.get("content-length")) > maxBodyBytes) throw invalidUpload()
    const raw = await readInvoiceCaptureBytes(request.body, maxBodyBytes, invalidUpload)
    let form: FormData
    try { form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": contentType } }).formData() }
    catch { throw invalidUpload() }
    const file = form.get("file")
    if (!(file instanceof File) || form.getAll("file").length !== 1 || file.size > INVOICE_CAPTURE_MAX_BYTES) throw invalidUpload()
    const data = await captureSupplierInvoicePdf(scope, { supplierId: form.get("supplierId"), requestKey: form.get("requestKey") }, new Uint8Array(await file.arrayBuffer()))
    return NextResponse.json({ success: true, data }, { headers })
  } catch (error) {
    const safe = toSafeActionError(error)
    const code = error instanceof BusinessRuleError ? error.code : safe.code
    const status = code === "AUTH_REQUIRED" ? 401 : code === "FORBIDDEN" ? 403 : code === "NOT_FOUND" ? 404 :
      code === "IDEMPOTENCY_CONFLICT" || code === "INVOICE_CAPTURE_DUPLICATE" ? 409 : code === "INVOICE_CAPTURE_UNAVAILABLE" ? 503 :
        code === "VALIDATION_ERROR" || code === "INVOICE_CAPTURE_UNSUPPORTED" ? 400 : 500
    return NextResponse.json({ success: false, code, error: safe.error }, { headers, status })
  }
}
