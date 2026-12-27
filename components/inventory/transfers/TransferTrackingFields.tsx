"use client"

import { useLocale, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type { TransferLineDTO } from "@/types/inventoryMovementTypes"
import { canReceiveTransferAllocation } from "@/types/transferLifecycle"
import type {
  TransferAllocationInput,
  TransferCommandLine,
  TransferTrackingRow,
} from "@/types/transferLifecycle"

type Draft = { serials: string; lot: string; expiry: string; quantity: string }
export type TrackingDrafts = Record<string, Draft[]>
export type TrackingInputLine = Pick<TransferLineDTO, "id" | "requestedQuantity"> & {
  item: Pick<TransferLineDTO["item"], "name" | "sku" | "trackSerialNumbers" | "trackBatches" | "trackExpiry">
}
const blank: Draft = { serials: "", lot: "", expiry: "", quantity: "" }
const qtyPattern = /^\d+(\.\d{1,3})?$/

export function submissionLines(
  lines: TrackingInputLine[],
  drafts: TrackingDrafts,
): TransferCommandLine[] | null {
  const result: TransferCommandLine[] = []
  for (const line of lines) {
    const allocations: TransferAllocationInput[] = []
    const seen = new Set<string>()
    for (const group of drafts[line.id] ?? [blank]) {
      const serialNumbers = group.serials
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
      const quantity = line.item.trackSerialNumbers ? serialNumbers.length : Number(group.quantity)
      if (
        (!line.item.trackSerialNumbers && !qtyPattern.test(group.quantity)) ||
        quantity <= 0 ||
        (line.item.trackBatches && !group.lot.trim()) ||
        (line.item.trackExpiry && !group.expiry)
      )
        return null
      for (const serial of serialNumbers) {
        if (seen.has(serial)) return null
        seen.add(serial)
      }
      allocations.push({
        quantity,
        ...(line.item.trackSerialNumbers ? { serialNumbers } : {}),
        ...(group.lot.trim() ? { batchNumber: group.lot.trim() } : {}),
        ...(group.expiry ? { expiryDate: group.expiry } : {}),
      })
    }
    if (
      allocations.reduce((sum, group) => sum + Math.round(group.quantity * 1000), 0) !==
      Math.round(line.requestedQuantity * 1000)
    )
      return null
    result.push({ lineId: line.id, quantity: line.requestedQuantity, allocations })
  }
  return result
}

export function receiptSelection(
  rows: TransferTrackingRow[],
  quantities: Record<string, string>,
): TransferCommandLine[] | null {
  const lines = new Map<string, TransferCommandLine>()
  for (const row of rows) {
    if (!canReceiveTransferAllocation(row)) continue
    const input = quantities[row.allocationId]
    if (!input) continue
    if (!qtyPattern.test(input)) return null
    const quantity = Number(input)
    if (quantity === 0) continue
    if (
      quantity > row.inTransitQuantity ||
      (row.serialNumber && quantity !== 1)
    )
      return null
    const line = lines.get(row.lineId) ?? { lineId: row.lineId, quantity: 0, allocations: [] }
    line.allocations!.push({
      quantity,
      ...(row.serialNumber ? { serialNumbers: [row.serialNumber] } : {}),
      ...(row.batchNumber ? { batchNumber: row.batchNumber } : {}),
      ...(row.expiryDate ? { expiryDate: row.expiryDate } : {}),
    })
    line.quantity = Math.round((line.quantity + quantity) * 1000) / 1000
    lines.set(row.lineId, line)
  }
  return Array.from(lines.values())
}

export function TrackingSubmissionFields({
  lines,
  drafts,
  change,
}: {
  lines: TrackingInputLine[]
  drafts: TrackingDrafts
  change: (next: TrackingDrafts) => void
}) {
  const t = useTranslations("inventoryTransferLifecycle.tracking")
  return (
    <div className="space-y-4">
      {lines.map((line) => {
        const groups = drafts[line.id] ?? [blank]
        function update(i: number, key: keyof Draft, value: string) {
          change({ ...drafts, [line.id]: groups.map((g, n) => (n === i ? { ...g, [key]: value } : g)) })
        }
        return (
          <fieldset
            key={line.id}
            className="space-y-3 rounded-lg border border-[var(--dash-border-subtle)] p-3"
          >
            <legend className="font-medium">
              {line.item.name} · {line.item.sku}
            </legend>
            <p className="text-sm">{t("selectQuantity", { count: line.requestedQuantity })}</p>
            {groups.map((g, i) => {
              const base = `tracking-${line.id}-${i}`
              return (
                <div key={i} className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={base + "-lot"}>{t(line.item.trackBatches ? "lot" : "optionalLot")}</Label>
                    <Input
                      id={base + "-lot"}
                      value={g.lot}
                      onChange={(e) => update(i, "lot", e.target.value)}
                    />
                  </div>
                  <div>
                    <Label htmlFor={base + "-expiry"}>
                      {t(line.item.trackExpiry ? "expiry" : "optionalExpiry")}
                    </Label>
                    <Input
                      id={base + "-expiry"}
                      type="date"
                      value={g.expiry}
                      onChange={(e) => update(i, "expiry", e.target.value)}
                    />
                  </div>
                  {line.item.trackSerialNumbers ? (
                    <div className="sm:col-span-2">
                      <Label htmlFor={base + "-serials"}>{t("serials")}</Label>
                      <Textarea
                        id={base + "-serials"}
                        rows={3}
                        autoCapitalize="off"
                        spellCheck={false}
                        value={g.serials}
                        onChange={(e) => update(i, "serials", e.target.value)}
                      />
                    </div>
                  ) : (
                    <div>
                      <Label htmlFor={base + "-qty"}>{t("quantity")}</Label>
                      <Input
                        id={base + "-qty"}
                        type="number"
                        min="0.001"
                        step="0.001"
                        inputMode="decimal"
                        value={g.quantity}
                        onChange={(e) => update(i, "quantity", e.target.value)}
                      />
                    </div>
                  )}
                  {groups.length > 1 && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => change({ ...drafts, [line.id]: groups.filter((_, n) => n !== i) })}
                    >
                      {t("removeGroup")}
                    </Button>
                  )}
                </div>
              )
            })}
            <Button
              type="button"
              variant="outline"
              onClick={() => change({ ...drafts, [line.id]: [...groups, blank] })}
            >
              {t("addGroup")}
            </Button>
          </fieldset>
        )
      })}
    </div>
  )
}

export function TrackingReceiptFields({
  lines,
  rows,
  quantities,
  change,
}: {
  lines: TransferLineDTO[]
  rows: TransferTrackingRow[]
  quantities: Record<string, string>
  change: (next: Record<string, string>) => void
}) {
  const t = useTranslations("inventoryTransferLifecycle.tracking")
  return (
    <div className="space-y-3">
      {lines.map((line) => {
        const pending = rows.filter((row) => row.lineId === line.id && canReceiveTransferAllocation(row))
        if (!pending.length) return null
        return (
          <fieldset key={line.id} className="space-y-2">
            <legend className="font-medium">
              {line.item.name} · {line.item.sku}
            </legend>
            {pending.map((row) => {
              const identity = [row.serialNumber, row.batchNumber, row.expiryDate].filter(Boolean).join(" · ")
              return row.serialNumber ? (
                <label key={row.allocationId} className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={quantities[row.allocationId] === "1"}
                    onChange={(e) =>
                      change({ ...quantities, [row.allocationId]: e.target.checked ? "1" : "" })
                    }
                  />
                  {identity}
                </label>
              ) : (
                <div key={row.allocationId}>
                  <Label htmlFor={row.allocationId}>
                    {t("receiveLot", { identity, count: row.inTransitQuantity })}
                  </Label>
                  <Input
                    id={row.allocationId}
                    type="number"
                    min="0"
                    max={row.inTransitQuantity}
                    step="0.001"
                    inputMode="decimal"
                    value={quantities[row.allocationId] ?? ""}
                    onChange={(e) => change({ ...quantities, [row.allocationId]: e.target.value })}
                  />
                </div>
              )
            })}
          </fieldset>
        )
      })}
    </div>
  )
}

export function TrackingBalances({
  lines,
  rows,
  source,
  destination,
}: {
  lines: TransferLineDTO[]
  rows: TransferTrackingRow[]
  source: string
  destination: string
}) {
  const t = useTranslations("inventoryTransferLifecycle.tracking")
  const damage = useTranslations("inventoryTransferLifecycle.damage")
  const locale = useLocale()
  if (!rows.length) return null
  return (
    <section
      aria-label={t("balances")}
      className="space-y-4 rounded-lg border border-[var(--dash-border-subtle)] p-4"
    >
      <h2 className="font-semibold">{t("balances")}</h2>
      {lines.map((line) => {
        const selected = rows.filter((row) => row.lineId === line.id)
        const first = selected[0]
        if (!first) return null
        return (
          <div key={line.id} className="space-y-2">
            <h3 className="font-medium">
              {line.item.name} · {line.item.sku}
            </h3>
            {first.sourceQuantity !== null && first.sourceValue !== null && <p>
              {t("siteBalance", {
                site: source,
                qty: first.sourceQuantity,
                value: first.sourceValue,
                currency: first.siteCurrency,
              })}
            </p>}
            {first.destinationQuantity !== null && first.destinationValue !== null && <p>
              {t("siteBalance", {
                site: destination,
                qty: first.destinationQuantity,
                value: first.destinationValue,
                currency: first.siteCurrency,
              })}
            </p>}
            <ul className="space-y-2">
              {selected.map((row) => (
                <li key={row.allocationId} className="border-l-2 border-[var(--dash-border-subtle)] pl-3">
                  <p className="font-medium">
                    {[row.serialNumber, row.batchNumber, row.expiryDate].filter(Boolean).join(" · ")}
                  </p>
                  {row.receiptHold && <p>{t(row.receiptHold === "EXPIRED" ? "expiredHold" : "currencyHold")}</p>}
                  <p>
                    {t("transit", {
                      qty: row.inTransitQuantity,
                      value: row.inTransitValue,
                      currency: row.currency,
                    })}
                  </p>
                  <p>
                    {t("received", {
                      qty: row.receivedQuantity,
                      value: row.receivedValue,
                      currency: row.currency,
                    })}
                  </p>
                  {!!row.quarantinedQuantity && <p>{damage("quarantineBalance", { quantity: row.quarantinedQuantity, value: row.quarantinedValue ?? "—", currency: row.currency })}</p>}
                  {!!row.damageWrittenOffQuantity && <p>{damage("damageLoss", { quantity: row.damageWrittenOffQuantity, value: row.damageWrittenOffValue ?? "—", currency: row.currency })}</p>}
                  {!!row.disposedQuantity && <p>{t("writtenOff", { quantity: row.disposedQuantity, value: row.disposedValue ?? "0.00", currency: row.currency })}</p>}
                  {!!row.movements?.length && (
                    <details className="mt-1 text-sm">
                      <summary className="cursor-pointer">{t("movements")}</summary>
                      <ul className="pl-3">
                        {row.movements.map((move) => (
                          <li key={move.id} className="py-1">
                            <p>
                              {t(move.kind === "DISPATCH" ? "dispatchMovement" : "receiptMovement", {
                                quantity: move.quantity,
                                value: move.value,
                                currency: row.currency,
                              })}
                            </p>
                            <p className="break-all text-[var(--dash-text-muted)]">
                              <time dateTime={move.occurredAt}>
                                {new Date(move.occurredAt).toLocaleString(locale)}
                              </time>{" "}
                              · {move.id}
                            </p>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )
      })}
    </section>
  )
}
