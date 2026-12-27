import "server-only"

import { execFile } from "node:child_process"
import { join } from "node:path"
import {
  emptyInvoiceCaptureExtraction,
  interpretInvoiceCaptureRows,
  type InvoiceCaptureExtraction,
  type InvoiceCaptureLayout,
  type InvoiceCapturePdfRow,
} from "./invoice-capture-parser-templates"

export type {
  InvoiceCaptureExtractedLine,
  InvoiceCaptureExtraction,
  InvoiceCaptureHeader,
  InvoiceCaptureLayout,
  InvoiceCaptureSource,
  InvoiceCaptureWarning,
} from "./invoice-capture-parser-templates"

const MAX_INPUT_BYTES = 5 * 1024 * 1024
const MAX_PARALLEL_PARSERS = 2
const WORKER_DEADLINE_MS = 25_000
const MAX_OUTPUT_BYTES = 192 * 1024
let activeParsers = 0

type WorkerResult =
  | { status: "OK"; rows: InvoiceCapturePdfRow[] }
  | { status: "PDF_UNREADABLE" | "DOCUMENT_LIMIT_EXCEEDED" }

export class InvoiceCaptureParserUnavailableError extends Error {
  readonly code = "INVOICE_CAPTURE_PARSER_UNAVAILABLE"

  constructor() {
    super("Invoice document extraction is temporarily unavailable.")
    this.name = "InvoiceCaptureParserUnavailableError"
  }
}

function isParserRow(row: unknown): row is InvoiceCapturePdfRow {
  if (!row || typeof row !== "object" || !("page" in row) || !("columns" in row)) return false
  return typeof row.page === "number" && Number.isSafeInteger(row.page) && row.page > 0 &&
    Array.isArray(row.columns) && row.columns.every(column => typeof column === "string")
}

function runParser(bytes: Uint8Array): Promise<WorkerResult> {
  const workerPath = join(process.cwd(), "services", "purchasing", "invoice-capture-parser-worker.mjs")
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production" }
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--max-old-space-size=96", workerPath], {
      env,
      encoding: "utf8",
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: WORKER_DEADLINE_MS,
      windowsHide: true,
      killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (error) {
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ status: "DOCUMENT_LIMIT_EXCEEDED" })
        return reject(new InvoiceCaptureParserUnavailableError())
      }
      try {
        const result: WorkerResult = JSON.parse(stdout)
        if (result.status === "PDF_UNREADABLE" || result.status === "DOCUMENT_LIMIT_EXCEEDED" ||
            (result.status === "OK" && Array.isArray(result.rows) && result.rows.every(isParserRow))) return resolve(result)
      } catch {
        // Never pass the worker output or parser diagnostics to callers.
      }
      reject(new InvoiceCaptureParserUnavailableError())
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(Buffer.from(bytes))
  })
}

/** Isolated, local extraction for the two synthetic qualification templates. */
export async function extractInvoiceCapture(bytes: Uint8Array, layout: InvoiceCaptureLayout): Promise<InvoiceCaptureExtraction> {
  if (bytes.byteLength > MAX_INPUT_BYTES) return emptyInvoiceCaptureExtraction("DOCUMENT_LIMIT_EXCEEDED")
  if (Buffer.from(bytes.subarray(0, 5)).toString("ascii") !== "%PDF-") {
    return emptyInvoiceCaptureExtraction("PDF_UNREADABLE")
  }
  if (activeParsers >= MAX_PARALLEL_PARSERS) throw new InvoiceCaptureParserUnavailableError()
  activeParsers += 1
  try {
    const result = await runParser(bytes)
    if (result.status !== "OK") return emptyInvoiceCaptureExtraction(result.status)
    return interpretInvoiceCaptureRows(result.rows, layout)
  } finally {
    activeParsers -= 1
  }
}
