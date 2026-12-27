/** @jest-environment node */

import { POST } from "../route"
import { requireSession } from "@/lib/security/auth-session"
import { authorizeInvoiceCaptureUpload, captureSupplierInvoicePdf } from "@/services/purchasing/invoice-capture-intake"
import { ForbiddenError } from "@/services/_shared/action-errors"

jest.mock("@/lib/security/auth-session", () => ({ requireSession: jest.fn() }))
jest.mock("@/services/purchasing/invoice-capture-intake", () => ({ authorizeInvoiceCaptureUpload: jest.fn(), captureSupplierInvoicePdf: jest.fn() }))

const claims = { tenantId: "org-a", userId: "maker-a", sessionId: "session-a", sessionToken: "fixture-token" }

describe("supplier invoice capture upload route", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.replaceProperty(process, "env", {
      ...process.env, NEXT_PUBLIC_BASE_URL: "https://stoquify.example",
      STOQUIFY_AP_INVOICE_CAPTURE_ENABLED: "true",
      STOQUIFY_AP_INVOICE_CAPTURE_PILOTS: JSON.stringify([{ organizationId: "org-a", supplierId: "supplier-a", layout: "layout-a", supplierReference: "fixture-a" }]),
    })
    jest.mocked(requireSession).mockResolvedValue({ claims } as Awaited<ReturnType<typeof requireSession>>)
    jest.mocked(authorizeInvoiceCaptureUpload).mockResolvedValue(undefined)
  })
  afterEach(() => jest.restoreAllMocks())

  function upload(origin = "https://stoquify.example") {
    const form = new FormData()
    form.append("file", new Blob(["%PDF-test"], { type: "application/pdf" }), "invoice.pdf")
    form.set("supplierId", "supplier-a")
    form.set("requestKey", "fixture-request-1")
    form.set("organizationId", "ignored-untrusted-tenant")
    return new Request("https://stoquify.example/api/purchasing/invoice-captures", { method: "POST", headers: { Origin: origin }, body: form })
  }

  it("authorizes the bound preparer before passing parsed bytes to storage intake", async () => {
    const request = upload()
    const response = await POST(request)
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("private, no-store")
    const scope = { organizationId: "org-a", actorId: "maker-a", sessionId: claims.sessionId, sessionToken: claims.sessionToken }
    expect(authorizeInvoiceCaptureUpload).toHaveBeenCalledWith(scope)
    expect(captureSupplierInvoicePdf).toHaveBeenCalledWith(scope, { supplierId: "supplier-a", requestKey: "fixture-request-1" }, new Uint8Array(Buffer.from("%PDF-test")))
  })

  it("rejects an unauthorized actor before consuming the upload body", async () => {
    jest.mocked(authorizeInvoiceCaptureUpload).mockRejectedValueOnce(new ForbiddenError())
    const request = upload()
    const response = await POST(request)
    expect(response.status).toBe(403)
    expect(request.bodyUsed).toBe(false)
    expect(captureSupplierInvoicePdf).not.toHaveBeenCalled()
  })

  it("rejects cross-origin requests and disabled pilots before reading bytes", async () => {
    const crossOrigin = upload("https://other.example")
    expect((await POST(crossOrigin)).status).toBe(403)
    expect(crossOrigin.bodyUsed).toBe(false)
    process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED = "false"
    const disabled = upload()
    expect((await POST(disabled)).status).toBe(404)
    expect(disabled.bodyUsed).toBe(false)
    expect(authorizeInvoiceCaptureUpload).not.toHaveBeenCalled()
  })
})
