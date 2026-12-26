import { previewStockCountScans } from "../inventory-count-scan-preview"

jest.mock("server-only", () => ({}))

const scope = { organizationId: "tenant-a", locationId: "site-a" }
const worksheet = {
  ...scope,
  id: "count-1",
  status: "FROZEN",
  snapshotHash: "sha256:" + "a".repeat(64),
  lines: [
    { id: "line-1", locationId: scope.locationId, item: { id: "item-1", organizationId: scope.organizationId, barcode: "00123" } },
    { id: "line-2", locationId: scope.locationId, item: { id: "item-2", organizationId: scope.organizationId, barcode: "CaseCode" } },
    { id: "line-3", locationId: scope.locationId, item: { id: "item-3", organizationId: scope.organizationId, barcode: null } },
  ],
}
const batch = (scans: { id: string; barcode: string }[]) => ({
  countSessionId: worksheet.id,
  snapshotHash: worksheet.snapshotHash,
  scans,
})

it("matches exact barcodes within the frozen sheet and counts distinct events with the same barcode", () => {
  const input = batch([
    { id: "evt1", barcode: "00123" },
    { id: "evt2", barcode: "00123" },
    { id: "evt3", barcode: "123" },
    { id: "evt4", barcode: "casecode" },
    { id: "evt5", barcode: "CaseCode " },
    { id: "evt6", barcode: "CaseCode" },
  ])
  const preview = previewStockCountScans(input, worksheet, scope)
  expect(preview.mode).toBe("PREVIEW_ONLY")
  expect(preview.outcomes.map(row => row.status)).toEqual([
    "MATCHED", "MATCHED", "UNKNOWN_IN_WORKSHEET", "UNKNOWN_IN_WORKSHEET", "UNKNOWN_IN_WORKSHEET", "MATCHED",
  ])
  expect(preview.suggestedLines).toEqual([
    { lineId: "line-1", itemId: "item-1", suggestedUnitCount: 2 },
    { lineId: "line-2", itemId: "item-2", suggestedUnitCount: 1 },
  ])
  expect(previewStockCountScans(input, worksheet, scope)).toEqual(preview)
})

it("deduplicates only identical event IDs within the batch and excludes every occurrence of a conflicting ID", () => {
  const result = previewStockCountScans(batch([
    { id: "dup", barcode: "00123" },
    { id: "dup", barcode: "00123" },
    { id: "conflict", barcode: "00123" },
    { id: "conflict", barcode: "CaseCode" },
  ]), worksheet, scope)
  expect(result.outcomes.map(row => row.status)).toEqual([
    "MATCHED", "REPEATED_SCAN_ID", "CONFLICTING_SCAN_ID", "CONFLICTING_SCAN_ID",
  ])
  expect(result.suggestedLines).toEqual([{ lineId: "line-1", itemId: "item-1", suggestedUnitCount: 1 }])
})

it("reports ambiguous barcode mappings without choosing an item", () => {
  const overlapping = { ...worksheet.lines[0], id: "other", item: { ...worksheet.lines[0].item, id: "other-item" } }
  const result = previewStockCountScans(batch([{ id: "one", barcode: "00123" }]), {
    ...worksheet, lines: [...worksheet.lines, overlapping],
  }, scope)
  expect(result.outcomes).toEqual([{ index: 1, scanId: "one", status: "AMBIGUOUS_IN_WORKSHEET" }])
  expect(result.suggestedLines).toEqual([])
})

it("fails closed for a different tenant, site, count, status or frozen digest", () => {
  const input = batch([{ id: "one", barcode: "00123" }])
  expect(() => previewStockCountScans(input, worksheet, { ...scope, organizationId: "other" })).toThrow("not found")
  expect(() => previewStockCountScans(input, worksheet, { ...scope, locationId: "other" })).toThrow("not found")
  expect(() => previewStockCountScans({ ...input, countSessionId: "other" }, worksheet, scope)).toThrow("not found")
  expect(() => previewStockCountScans(input, { ...worksheet, status: "SUBMITTED" }, scope)).toThrow("Reload")
  expect(() => previewStockCountScans({ ...input, snapshotHash: "sha256:" + "b".repeat(64) }, worksheet, scope)).toThrow("Reload")
  for (const badLine of [
    { ...worksheet.lines[0], locationId: "other" },
    { ...worksheet.lines[0], item: { ...worksheet.lines[0].item, organizationId: "other" } },
  ]) {
    expect(() => previewStockCountScans(input, { ...worksheet, lines: [badLine] }, scope)).toThrow("outside its site")
  }
})

it("rejects out-of-contract batches and scanner control bytes", () => {
  expect(() => previewStockCountScans(batch([]), worksheet, scope)).toThrow()
  expect(() => previewStockCountScans(batch(Array.from({ length: 201 }, (_, index) => ({
    id: String(index), barcode: "00123",
  }))), worksheet, scope)).toThrow()
  expect(() => previewStockCountScans(batch([{ id: "one", barcode: "00123\n" }]), worksheet, scope)).toThrow()
  expect(() => previewStockCountScans(batch([{ id: "one", barcode: " " }]), worksheet, scope)).toThrow()
})
