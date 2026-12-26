/** @jest-environment node */

import { captureDigest, invoiceCaptureStorage, readInvoiceCaptureBytes } from "../invoice-capture-storage"
import { invoiceCaptureEnabledForOrganization, invoiceCapturePilot } from "../invoice-capture-config"

const bytes = Buffer.from("%PDF-synthetic-storage-test")
const key = "ap-invoice/fixture"

describe("private supplier invoice capture storage", () => {
  beforeEach(() => {
    jest.replaceProperty(process, "env", {
      ...process.env, NEXT_PUBLIC_BASE_URL: "https://stoquify.example",
      STOQUIFY_AP_INVOICE_CAPTURE_ENABLED: "true",
      STOQUIFY_AP_INVOICE_CAPTURE_PILOTS: JSON.stringify([{ organizationId: "org-a", supplierId: "supplier-a", layout: "layout-a", supplierReference: "fixture-a" }]),
      STOQUIFY_AP_INVOICE_CAPTURE_GATEWAY_URL: "https://storage.example/ap",
      STOQUIFY_AP_INVOICE_CAPTURE_GATEWAY_TOKEN: "fixture-token-for-private-storage-tests",
    })
  })

  afterEach(() => jest.restoreAllMocks())

  it("fails closed outside the exact configured tenant and supplier", () => {
    expect(invoiceCaptureEnabledForOrganization("org-a")).toBe(true)
    expect(invoiceCapturePilot("org-b", "supplier-a")).toBeUndefined()
    expect(invoiceCapturePilot("org-a", "supplier-b")).toBeUndefined()
    process.env.STOQUIFY_AP_INVOICE_CAPTURE_ENABLED = "false"
    expect(invoiceCaptureEnabledForOrganization("org-a")).toBe(false)
    expect(invoiceCaptureStorage().name).toMatch(/^ap-invoice-private-gateway-v1:/)
  })

  it("checks the immutable write receipt and only retains a scan bound to the same digest", async () => {
    const fetchMock = jest.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { headers: { "x-content-sha256": captureDigest(bytes), "x-immutable-object-sha256": captureDigest(key) } }))
      .mockResolvedValueOnce(Response.json({ sha256: captureDigest(bytes), verdict: "CLEAN", reference: "scan-fixture-1" }))
      .mockResolvedValueOnce(Response.json({ sha256: "a".repeat(64), verdict: "CLEAN", reference: "scan-fixture-2" }))
    const storage = invoiceCaptureStorage()
    await storage.put(key, bytes)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "PUT", redirect: "error", cache: "no-store" })
    await expect(storage.scan(bytes, captureDigest(bytes))).resolves.toEqual({ sha256: captureDigest(bytes), verdict: "CLEAN", referenceHash: captureDigest("scan-fixture-1") })
    await expect(storage.scan(bytes, captureDigest(bytes))).rejects.toMatchObject({ code: "INVOICE_CAPTURE_UNAVAILABLE" })
  })

  it("rejects a gateway response without immutable write evidence", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { headers: { "x-content-sha256": captureDigest(bytes) } }))
    await expect(invoiceCaptureStorage().put(key, bytes)).rejects.toMatchObject({ code: "INVOICE_CAPTURE_UNAVAILABLE" })
  })

  it("stops a streamed body at its configured bound without using Content-Length", async () => {
    const cancel = jest.fn()
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(3)); controller.enqueue(new Uint8Array(3)) }, cancel })
    await expect(readInvoiceCaptureBytes(stream, 5, () => new Error("Limit exceeded"))).rejects.toThrow("Limit exceeded")
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})
