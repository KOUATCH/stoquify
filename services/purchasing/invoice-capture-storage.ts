import "server-only"
import { createHash } from "node:crypto"
import { z } from "zod"
import { BusinessRuleError } from "@/services/_shared/action-errors"
import { INVOICE_CAPTURE_MAX_BYTES } from "./invoice-capture-config"

export function captureDigest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex")
}

const digestSchema = z.string().regex(/^[0-9a-f]{64}$/)
export const invoiceCaptureScanProofSchema = z.object({
  sha256: digestSchema,
  verdict: z.enum(["CLEAN", "REJECTED"]),
  referenceHash: digestSchema,
}).strict()

type ScanProof = z.infer<typeof invoiceCaptureScanProofSchema>
export type InvoiceCaptureStorage = {
  name: string
  put(key: string, bytes: Uint8Array): Promise<void>
  get(key: string): Promise<Uint8Array>
  scan(bytes: Uint8Array, digest: string): Promise<ScanProof>
}

function unavailable() {
  return new BusinessRuleError("Private invoice storage or scanning is unavailable.", "INVOICE_CAPTURE_UNAVAILABLE")
}

export async function readInvoiceCaptureBytes(stream: ReadableStream<Uint8Array> | null, limit: number, tooLarge: () => Error) {
  if (!stream) throw tooLarge()
  const reader = stream.getReader()
  const parts: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(parts, length)
      length += value.byteLength
      if (length > limit) {
        await reader.cancel().catch(() => undefined)
        throw tooLarge()
      }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
}

export function invoiceCaptureStorage(): InvoiceCaptureStorage {
  const token = process.env.STOQUIFY_AP_INVOICE_CAPTURE_GATEWAY_TOKEN
  let base: string
  try {
    const url = new URL(process.env.STOQUIFY_AP_INVOICE_CAPTURE_GATEWAY_URL ?? "")
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || !token || token.length < 32) throw unavailable()
    base = url.href.replace(/\/$/, "")
  } catch { throw unavailable() }

  async function request(path: string, method: string, bytes?: Uint8Array) {
    try {
      const response = await fetch(base + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(bytes ? { "Content-Type": "application/octet-stream", "X-Content-SHA256": captureDigest(bytes) } : {}) },
        body: bytes ? new Uint8Array(bytes) : undefined,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) throw unavailable()
      return response
    } catch { throw unavailable() }
  }

  return {
    name: `ap-invoice-private-gateway-v1:${captureDigest(base)}`,
    async put(key, bytes) {
      const response = await request(`/objects/${encodeURIComponent(key)}`, "PUT", bytes)
      if (response.headers.get("x-content-sha256") !== captureDigest(bytes) || response.headers.get("x-immutable-object-sha256") !== captureDigest(key)) throw unavailable()
    },
    async get(key) {
      return readInvoiceCaptureBytes((await request(`/objects/${encodeURIComponent(key)}`, "GET")).body, INVOICE_CAPTURE_MAX_BYTES, unavailable)
    },
    async scan(bytes, digest) {
      const response = await request("/scan", "POST", bytes)
      const data = await readInvoiceCaptureBytes(response.body, 4096, unavailable)
      const result = z.object({ sha256: digestSchema, verdict: z.enum(["CLEAN", "REJECTED"]), reference: z.string().min(1).max(200) })
      try {
        const value = result.parse(JSON.parse(data.toString("utf8")))
        if (value.sha256 !== digest) throw unavailable()
        return { sha256: digest, verdict: value.verdict, referenceHash: captureDigest(value.reference) }
      } catch { throw unavailable() }
    },
  }
}
