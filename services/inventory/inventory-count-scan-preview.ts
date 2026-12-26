import "server-only"

import { z } from "zod"
import { BusinessRuleError, ConflictError, NotFoundError } from "@/services/_shared/action-errors"

const scanBatch = z.object({
  countSessionId: z.string().min(1).max(128),
  snapshotHash: z.string().length(71).regex(/^sha256:[a-f0-9]{64}$/),
  scans: z.array(z.object({
    id: z.string().min(1).max(100).refine(value => !/[^A-Za-z0-9_-]/.test(value)),
    barcode: z.string().min(1).max(128).refine(value => !/[^ -~]/.test(value) && value.trim().length > 0),
  }).strict()).min(1).max(200),
}).strict()

type CountSite = { organizationId: string; locationId: string }
type CountWorksheet = CountSite & {
  id: string
  status: string
  snapshotHash: string | null
  lines: ReadonlyArray<{
    id: string
    locationId: string
    item: { id: string; organizationId: string; barcode: string | null }
  }>
}

/** The worksheet and site scope must come from a trusted, authorized caller. */
export function previewStockCountScans(raw: unknown, worksheet: CountWorksheet, scope: CountSite) {
  const input = scanBatch.parse(raw)
  if (worksheet.id !== input.countSessionId || worksheet.organizationId !== scope.organizationId
    || worksheet.locationId !== scope.locationId) {
    throw new NotFoundError("Stock count session was not found for this site.")
  }
  if (worksheet.status !== "FROZEN" || !worksheet.snapshotHash || worksheet.snapshotHash !== input.snapshotHash) {
    throw new ConflictError("Reload the frozen stock count before previewing scans.")
  }

  const linesByBarcode = new Map<string, CountWorksheet["lines"][number][]>()
  for (const line of worksheet.lines) {
    if (line.locationId !== scope.locationId || line.item.organizationId !== scope.organizationId) {
      throw new BusinessRuleError("Stock count worksheet contains a line outside its site or organization.")
    }
    if (line.item.barcode) {
      const matches = linesByBarcode.get(line.item.barcode) ?? []
      matches.push(line)
      linesByBarcode.set(line.item.barcode, matches)
    }
  }

  const scansById = new Map<string, { firstBarcode: string; conflict: boolean }>()
  for (const scan of input.scans) {
    const previous = scansById.get(scan.id)
    if (!previous) scansById.set(scan.id, { firstBarcode: scan.barcode, conflict: false })
    else if (previous.firstBarcode !== scan.barcode) previous.conflict = true
  }

  const seen = new Set<string>()
  const suggestedLines = new Map<string, { lineId: string; itemId: string; suggestedUnitCount: number }>()
  const outcomes = input.scans.map((scan, index) => {
    const row = { index: index + 1, scanId: scan.id }
    if (scansById.get(scan.id)?.conflict) return { ...row, status: "CONFLICTING_SCAN_ID" as const }
    if (seen.has(scan.id)) return { ...row, status: "REPEATED_SCAN_ID" as const }
    seen.add(scan.id)
    const matches = linesByBarcode.get(scan.barcode)
    if (!matches) return { ...row, status: "UNKNOWN_IN_WORKSHEET" as const }
    if (matches.length > 1) return { ...row, status: "AMBIGUOUS_IN_WORKSHEET" as const }

    const line = matches[0]
    const suggestion = suggestedLines.get(line.id) ?? { lineId: line.id, itemId: line.item.id, suggestedUnitCount: 0 }
    suggestion.suggestedUnitCount += 1
    suggestedLines.set(line.id, suggestion)
    return { ...row, status: "MATCHED" as const, lineId: line.id }
  })

  return {
    countSessionId: worksheet.id,
    snapshotHash: worksheet.snapshotHash,
    mode: "PREVIEW_ONLY" as const,
    outcomes,
    suggestedLines: [...suggestedLines.values()],
  }
}
