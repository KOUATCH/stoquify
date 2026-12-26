"use client"

import { useLocale, useTranslations } from "next-intl"
import { z } from "zod"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import type { PurchaseReceivingLine } from "@/services/purchase-order/purchase-receiving-contracts"

const dispositions = ["ACCEPT", "HOLD", "REJECT"] as const
export type MixedReceiptDisposition = (typeof dispositions)[number]

const entrySchema = z.object({
  quantity: z.string().max(40),
  batch: z.string().max(191),
  expiry: z.string().max(10),
  serials: z.string().max(960000),
  reason: z.string().max(500),
}).strict()

export const mixedReceiptEntriesSchema = z.record(z.object({
  ACCEPT: entrySchema.optional(),
  HOLD: entrySchema.optional(),
  REJECT: entrySchema.optional(),
}).strict()).refine(value => Object.keys(value).length <= 200)

export type MixedReceiptEntry = z.infer<typeof entrySchema>
export type MixedReceiptEntries = z.infer<typeof mixedReceiptEntriesSchema>
export const emptyMixedReceiptEntry = (): MixedReceiptEntry => ({ quantity: "", batch: "", expiry: "", serials: "", reason: "" })

type MixedReceiptAllocationForm = {
  lineId: string
  disposition: MixedReceiptDisposition
  receivedQuantity: number
  batchNumber?: string
  expiryDate?: string
  serialNumbers?: string[]
  reason?: string
}

export function getMixedReceiptAllocations(entries: MixedReceiptEntries): MixedReceiptAllocationForm[] {
  return Object.entries(entries).flatMap(([lineId, portions]) => dispositions.flatMap(disposition => {
    const portion = portions[disposition]
    if (!portion?.quantity.trim() || Number(portion.quantity.replace(",", ".")) === 0) return []
    return [{
      lineId,
      disposition,
      receivedQuantity: Number(portion.quantity.replace(",", ".")),
      batchNumber: portion.batch.trim() || undefined,
      expiryDate: portion.expiry || undefined,
      serialNumbers: portion.serials.trim() ? portion.serials.split(/\r?\n/).map(value => value.trim()).filter(Boolean) : undefined,
      reason: portion.reason.trim() || undefined,
    }]
  }))
}

export function restoreMixedReceiptEntries(allocations: MixedReceiptAllocationForm[]): MixedReceiptEntries {
  const entries: MixedReceiptEntries = {}
  for (const portion of allocations) {
    const line = entries[portion.lineId] ??= {}
    line[portion.disposition] = {
      quantity: String(portion.receivedQuantity), batch: portion.batchNumber ?? "", expiry: portion.expiryDate ?? "",
      serials: portion.serialNumbers?.join("\n") ?? "", reason: portion.reason ?? "",
    }
  }
  return entries
}

export function MixedReceiptLineFields({ line, entries, onChange }: {
  line: PurchaseReceivingLine
  entries: MixedReceiptEntries[string] | undefined
  onChange: (disposition: MixedReceiptDisposition, name: keyof MixedReceiptEntry, value: string) => void
}) {
  const t = useTranslations("purchaseReceiving")
  const locale = useLocale()
  const name = locale === "fr" ? line.nameFr : line.nameEn
  const prefix = `mixed-${line.id}`
  return (
    <fieldset disabled={!line.active || Number(line.available) <= 0} className="min-w-0 space-y-3 rounded-lg border border-[var(--dash-border)] p-3">
      <legend className="px-1 font-semibold">{name}</legend>
      <p className="text-sm">{t("lineScope", { ordered: line.ordered, received: line.received, held: line.held, available: line.available })}</p>
      <div className="grid gap-3 sm:grid-cols-3">
        {dispositions.map(disposition => {
          const input = `${prefix}-${disposition.toLowerCase()}-quantity`
          return (
            <div key={disposition} className="min-w-0 space-y-1">
              <Label htmlFor={input}>{t(`mixedQuantity.${disposition}`)}</Label>
              <Input id={input} inputMode={line.trackSerialNumbers ? "numeric" : "decimal"} maxLength={40}
                value={entries?.[disposition]?.quantity ?? ""} aria-describedby={`${prefix}-precision`}
                onChange={event => onChange(disposition, "quantity", event.target.value)} />
            </div>
          )
        })}
      </div>
      <p id={`${prefix}-precision`} className="text-xs">{t(line.trackSerialNumbers ? "wholeUnits" : "precision")}</p>
      {dispositions.map(disposition => {
        const portion = entries?.[disposition]
        if (!portion || !(Number(portion.quantity.replace(",", ".")) > 0)) return null
        if (disposition === "ACCEPT" && !line.trackBatches && !line.trackExpiry && !line.trackSerialNumbers) return null
        const input = `${prefix}-${disposition.toLowerCase()}`
        return (
          <fieldset key={disposition} className="min-w-0 space-y-3 rounded-lg border border-[var(--dash-border)] p-3">
            <legend className="px-1 text-sm font-semibold">{t(`mixedDetails.${disposition}`)}</legend>
            {(line.trackBatches || line.trackExpiry) && <div className="grid gap-3 sm:grid-cols-2">
              {line.trackBatches && <div className="min-w-0 space-y-1">
                <Label htmlFor={`${input}-batch`}>{t("batch")}</Label>
                <Input id={`${input}-batch`} value={portion.batch} maxLength={191} onChange={event => onChange(disposition, "batch", event.target.value)} />
              </div>}
              {line.trackExpiry && <div className="min-w-0 space-y-1">
                <Label htmlFor={`${input}-expiry`}>{t(disposition === "REJECT" ? "mixedExpiryOptional" : "expiry")}</Label>
                <Input id={`${input}-expiry`} type="date" value={portion.expiry} required={disposition !== "REJECT"} onChange={event => onChange(disposition, "expiry", event.target.value)} />
              </div>}
            </div>}
            {line.trackSerialNumbers && <div className="space-y-1">
              <Label htmlFor={`${input}-serials`}>{t("serials")}</Label>
              <Textarea id={`${input}-serials`} aria-describedby={`${input}-serial-help`} value={portion.serials} maxLength={960000}
                onChange={event => onChange(disposition, "serials", event.target.value)} />
              <p id={`${input}-serial-help`} className="text-xs">{t("mixedSerialHelp")}</p>
            </div>}
            {disposition !== "ACCEPT" && <div className="space-y-1">
              <Label htmlFor={`${input}-reason`}>{t("mixedReason")}</Label>
              <Textarea id={`${input}-reason`} value={portion.reason} maxLength={500} required onChange={event => onChange(disposition, "reason", event.target.value)} />
            </div>}
          </fieldset>
        )
      })}
    </fieldset>
  )
}
