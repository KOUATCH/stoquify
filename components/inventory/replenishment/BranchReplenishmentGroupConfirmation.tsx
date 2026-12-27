"use client"

import { useEffect, useRef, useState, type FormEvent } from "react"
import { z } from "zod"
import { useRouter } from "next/navigation"
import { Link } from "@/i18n/navigation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { createReviewedShortageGroup } from "@/actions/inventory/siteShortageReviewActions"
import type { BranchReplenishmentGroup, BranchReplenishmentResult, BranchReplenishmentRow } from "@/services/inventory/branch-replenishment.contracts"
import type { SiteShortageGroupResult } from "@/types/siteShortageFirming"

const id = z.string().min(1).max(191)
const positive = (places: number) => z.string().regex(new RegExp(`^\\d{1,9}(\\.\\d{1,${places}})?$`)).refine(value => Number(value) > 0)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const requestBase = z.object({
  organizationId: id, locationId: id, expectedDate: date, planningCutoff: date, requestId: z.string().uuid(),
})
const lineBase = z.object({
  itemId: id, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), previousDecisionId: z.string().uuid().nullable(), quantity: positive(3),
}).strict()
const requestSchema = z.discriminatedUnion("kind", [
  requestBase.extend({
    kind: z.literal("PURCHASE_ORDER"), supplierId: id, expectedCurrency: z.string().regex(/^[A-Z]{3}$/),
    lines: z.array(lineBase.extend({
      unitPrice: positive(2), taxRate: z.string().regex(/^\d{1,3}(\.\d{1,3})?$/).refine(value => Number(value) <= 100),
    })).min(1).max(100),
  }).strict(),
  requestBase.extend({ kind: z.literal("TRANSFER"), fromLocationId: id, lines: z.array(lineBase).min(1).max(100) }).strict(),
]).refine(value => new Set(value.lines.map(line => line.itemId)).size === value.lines.length)
type GroupRequest = z.infer<typeof requestSchema>
const receiptSchema = z.object({ kind: z.enum(["PURCHASE_ORDER", "TRANSFER"]), documentId: id, documentNumber: id }).strict()

const copy = {
  en: { title: "Review a grouped purchase", group: "Purchase group", delivery: "Expected delivery date", select: "Include",
    unitCost: "Unit price", tax: "Tax rate (%)", review: "Review purchase terms", confirm: "Create purchase draft",
    edit: "Edit terms", invalid: "Review the item selection, delivery date, prices and tax rates.",
    confirmHelp: "Confirm the supplier, quantities and terms for this purchase draft.",
    pending: "The draft outcome is uncertain. Retry the original request to recover it.",
    submitting: "Checking the draft…", retry: "Retry original request", request: "Request",
    blocked: "The group changed or is unavailable. Refresh the branch and review it again.",
    refresh: "Refresh branch review", storage: "Local request recovery could not be saved.",
    created: "Purchase draft", native: "Open purchase order", currency: "Currency", quantity: "Quantity",
    transferTitle: "Review a grouped transfer", transferGroup: "Transfer group", transferDate: "Requested transfer date",
    transferReview: "Review transfer details", transferConfirm: "Create transfer draft", transferCreated: "Transfer draft",
    transferNative: "Open transfer", transferHelp: "Confirm the donor branch, quantities and requested date.",
    transferInvalid: "Review the item selection and requested transfer date." },
  fr: { title: "Vérifier un achat groupé", group: "Groupe d’achats", delivery: "Date de livraison prévue", select: "Inclure",
    unitCost: "Prix unitaire", tax: "Taux de taxe (%)", review: "Vérifier les conditions d’achat", confirm: "Créer le brouillon d’achat",
    edit: "Modifier les conditions", invalid: "Vérifiez les articles, la date, les prix et les taux de taxe.",
    confirmHelp: "Confirmez le fournisseur, les quantités et les conditions de ce brouillon.",
    pending: "Le résultat du brouillon est incertain. Réessayez la demande d’origine pour le récupérer.",
    submitting: "Vérification du brouillon…", retry: "Réessayer la demande d’origine", request: "Demande",
    blocked: "Le groupe a changé ou est indisponible. Actualisez l’examen du site et vérifiez le groupe.",
    refresh: "Actualiser l’examen du site", storage: "La demande de récupération n’a pas pu être enregistrée sur cet appareil.",
    created: "Brouillon d’achat", native: "Ouvrir le bon de commande", currency: "Devise", quantity: "Quantité",
    transferTitle: "Vérifier un transfert groupé", transferGroup: "Groupe de transferts", transferDate: "Date de transfert demandée",
    transferReview: "Vérifier les détails du transfert", transferConfirm: "Créer le brouillon de transfert", transferCreated: "Brouillon de transfert",
    transferNative: "Ouvrir le transfert", transferHelp: "Confirmez le site donneur, les quantités et la date demandée.",
    transferInvalid: "Vérifiez les articles et la date de transfert demandée." },
} as const

function matchesReceipt(data: SiteShortageGroupResult, request: GroupRequest) {
  return data.kind === request.kind && receiptSchema.safeParse({ kind: data.kind, documentId: data.documentId, documentNumber: data.documentNumber }).success &&
    data.lines.length === request.lines.length && new Set(data.lines.map(line => line.itemId)).size === request.lines.length &&
    request.lines.every(line => data.lines.some(saved => saved.itemId === line.itemId && !!saved.decisionId && !!saved.nativeLineId))
}

export function BranchReplenishmentGroupConfirmation({ confirmation, groups, rows, locationId, currency, cutoff, businessDay, locale }: {
  confirmation: NonNullable<BranchReplenishmentResult["draftConfirmation"]>; groups: BranchReplenishmentGroup[]
  rows: BranchReplenishmentRow[]; locationId: string; currency: string; cutoff: string; businessDay: string; locale: "en" | "fr"
}) {
  const t = copy[locale]
  const router = useRouter()
  const { organizationId, actorId, purchaseEnabled, transferEnabled, heads } = confirmation
  const key = "stoquify:branch-draft:" + JSON.stringify([organizationId, actorId, locationId])
  const enabled = (kind: GroupRequest["kind"]) => kind === "PURCHASE_ORDER" ? purchaseEnabled : transferEnabled
  const eligible = groups.filter(group => enabled(group.kind) && group.lines.every(line => heads[line.itemId] && !heads[line.itemId].openDraft))
  const [selected, setSelected] = useState("")
  const [preview, setPreview] = useState<GroupRequest | null>(null)
  const [lastTerms, setLastTerms] = useState<GroupRequest | null>(null)
  const [pending, setPending] = useState<GroupRequest | null>(null)
  const [receipt, setReceipt] = useState<z.infer<typeof receiptSchema> | null>(null)
  const [error, setError] = useState<"invalid" | "blocked" | "storage" | null>(null)
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const group = eligible.find(candidate => candidate.key === selected) ?? eligible[0]
  const rowById = new Map(rows.map(row => [row.id, row]))

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(key)
      if (raw && raw.length <= 150000) {
        const saved = requestSchema.safeParse(JSON.parse(raw))
        if (saved.success && saved.data.organizationId === organizationId && saved.data.locationId === locationId) setPending(saved.data)
      }
      const last = sessionStorage.getItem(key + ":receipt")
      if (last && last.length <= 600) {
        const saved = receiptSchema.safeParse(JSON.parse(last))
        if (saved.success) setReceipt(saved.data)
      }
    } catch { setError("storage") }
  }, [key, locationId, organizationId])

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!group || !enabled(group.kind) || pending || busy) return
    const form = new FormData(event.currentTarget)
    const value = (name: string) => String(form.get(name) ?? "").trim().replace(",", ".")
    const expectedDate = value("delivery")
    const common = { organizationId, locationId, expectedDate, planningCutoff: cutoff, requestId: crypto.randomUUID() }
    const lines = group.lines.filter(line => form.has(`include-${line.itemId}`)).map(line => ({
      itemId: line.itemId, expectedRevision: line.revision, previousDecisionId: heads[line.itemId].previousDecisionId, quantity: String(line.quantity),
    }))
    const request = requestSchema.safeParse(group.kind === "PURCHASE_ORDER" ? {
      ...common, kind: group.kind, supplierId: group.sourceId, expectedCurrency: currency,
      lines: lines.map(line => ({ ...line, unitPrice: value(`price-${line.itemId}`), taxRate: value(`tax-${line.itemId}`) })),
    } : { ...common, kind: group.kind, fromLocationId: group.sourceId, lines })
    const earliest = group.kind === "PURCHASE_ORDER" ? group.date : businessDay
    if (!request.success || expectedDate < earliest || expectedDate > cutoff) { setError("invalid"); return }
    setError(null)
    setLastTerms(request.data)
    setPreview(request.data)
  }

  async function submit(command: GroupRequest) {
    if (inFlight.current || (!pending && !enabled(command.kind))) return
    try { sessionStorage.setItem(key, JSON.stringify(command)) }
    catch { setError("storage"); return }
    inFlight.current = true
    setPending(command); setBusy(true); setPreview(null); setError(null)
    try {
      const result = await createReviewedShortageGroup(command)
      if (result.success && result.data && matchesReceipt(result.data, command)) {
        const outcome = { kind: result.data.kind, documentId: result.data.documentId, documentNumber: result.data.documentNumber }
        try {
          sessionStorage.setItem(key + ":receipt", JSON.stringify(outcome))
          sessionStorage.removeItem(key)
        } catch { setError("storage") }
        setReceipt(outcome); setPending(null); router.refresh()
      } else if (["FORBIDDEN", "AUTH_REQUIRED", "NOT_FOUND", "VALIDATION_ERROR", "BUSINESS_RULE_VIOLATION", "CONFLICT", "IDEMPOTENCY_CONFLICT"].includes(result.error?.code ?? "")) {
        try { sessionStorage.removeItem(key) } catch { /* Keep the exact command if storage is unavailable. */ }
        setPending(null); setError("blocked")
      }
    } catch { /* The exact command remains available for recovery. */ }
    finally { inFlight.current = false; setBusy(false) }
  }

  const visibleRequest = pending ?? preview
  const isTransfer = (visibleRequest?.kind ?? group?.kind ?? receipt?.kind) === "TRANSFER"
  const shownSource = visibleRequest?.kind === "TRANSFER" ? visibleRequest.fromLocationId : visibleRequest?.supplierId
  if (!pending && !receipt && !error && !group) return null
  return <section className="space-y-3 rounded-lg border border-[var(--dash-border)] p-4" aria-labelledby="branch-purchase-title" aria-busy={busy}>
    <h2 id="branch-purchase-title" className="text-lg font-semibold">{isTransfer ? t.transferTitle : t.title}</h2>
    {error && <p role="alert">{error === "invalid" && isTransfer ? t.transferInvalid : t[error]}</p>}
    {error === "blocked" && <Button type="button" variant="outline" onClick={() => { setError(null); router.refresh() }}>{t.refresh}</Button>}
    {receipt && <p role="status">{receipt.kind === "TRANSFER" ? t.transferCreated : t.created} <Link href={`${receipt.kind === "TRANSFER" ? "/dashboard/inventory/transfers/" : "/dashboard/purchase-orders/"}${encodeURIComponent(receipt.documentId)}`} className="underline">{receipt.kind === "TRANSFER" ? t.transferNative : t.native} {receipt.documentNumber}</Link></p>}
    {visibleRequest && <>
      <p role="status">{busy ? t.submitting : pending ? t.pending : isTransfer ? t.transferHelp : t.confirmHelp}</p>
      <p className="text-sm">{isTransfer ? t.transferGroup : t.group} {groups.find(candidate => candidate.kind === visibleRequest.kind && candidate.sourceId === shownSource)?.sourceName ?? shownSource} · {isTransfer ? t.transferDate : t.delivery} {visibleRequest.expectedDate}{visibleRequest.kind === "PURCHASE_ORDER" && ` · ${t.currency} ${visibleRequest.expectedCurrency}`}</p>
      <ul className="space-y-1 text-sm">{visibleRequest.lines.map(line => <li key={line.itemId}>
        {rowById.get(line.itemId)?.sku ?? line.itemId} · {t.quantity} {line.quantity}{"unitPrice" in line && ` · ${t.unitCost} ${line.unitPrice} · ${t.tax} ${line.taxRate}`}
      </li>)}</ul>
      {pending && <p className="break-all text-xs">{t.request} {pending.requestId}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => void submit(visibleRequest)} disabled={busy || (!pending && !enabled(visibleRequest.kind))}>{pending ? t.retry : isTransfer ? t.transferConfirm : t.confirm}</Button>
        {!pending && <Button variant="outline" type="button" onClick={() => setPreview(null)}>{t.edit}</Button>}
      </div>
    </>}
    {group && !visibleRequest && error !== "blocked" && <form onSubmit={review} noValidate className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <div><Label htmlFor="branch-purchase-group">{isTransfer ? t.transferGroup : t.group}</Label>
          <select id="branch-purchase-group" className="dashboard-select w-full" value={group.key} onChange={event => { setSelected(event.target.value); setLastTerms(null); setError(null) }}>
            {eligible.map(option => <option key={option.key} value={option.key}>{option.kind === "TRANSFER" ? t.transferGroup : t.group} · {option.sourceName} · {option.date}</option>)}
          </select>
        </div>
        <div><Label htmlFor="branch-purchase-date">{isTransfer ? t.transferDate : t.delivery}</Label><Input id="branch-purchase-date" key={group.key} type="date" name="delivery" min={isTransfer ? businessDay : group.date} max={cutoff} defaultValue={lastTerms?.expectedDate ?? group.date} /></div>
      </div>
      {!isTransfer && <p className="text-sm">{t.currency} {currency}</p>}
      <fieldset key={group.key} className="space-y-2">{group.lines.map(line => {
        const saved = lastTerms?.lines.find(terms => terms.itemId === line.itemId)
        const savedPrice = lastTerms?.kind === "PURCHASE_ORDER" ? lastTerms.lines.find(terms => terms.itemId === line.itemId) : undefined
        return <div className="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--dash-border)] p-3" key={line.itemId}>
          <label className="flex min-w-44 items-center gap-2"><input type="checkbox" name={`include-${line.itemId}`} defaultChecked={!lastTerms || !!saved} />{t.select} {line.sku} · {line.quantity} {line.unit}</label>
          {!isTransfer && <>
            <div><Label htmlFor={`branch-price-${line.itemId}`}>{t.unitCost} · {line.sku}</Label><Input id={`branch-price-${line.itemId}`} name={`price-${line.itemId}`} inputMode="decimal" maxLength={16} defaultValue={savedPrice?.unitPrice ?? rowById.get(line.itemId)?.proposal?.unitCost ?? ""} /></div>
            <div><Label htmlFor={`branch-tax-${line.itemId}`}>{t.tax} · {line.sku}</Label><Input id={`branch-tax-${line.itemId}`} name={`tax-${line.itemId}`} inputMode="decimal" maxLength={8} defaultValue={savedPrice?.taxRate ?? ""} /></div>
          </>}
        </div>
      })}</fieldset>
      <Button type="submit">{isTransfer ? t.transferReview : t.review}</Button>
    </form>}
  </section>
}
