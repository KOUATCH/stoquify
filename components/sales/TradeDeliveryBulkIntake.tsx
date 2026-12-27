"use client"

import { useEffect, useRef, useState } from "react"
import { createReviewedDeliveryBulkDraftAction, previewDeliveryBulkIntakeAction, recoverReviewedDeliveryBulkDraftAction } from "@/actions/order-to-cash/delivery-bulk-intake.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  DELIVERY_BULK_HEADER,
  MAX_DELIVERY_BULK_BYTES,
  MAX_DELIVERY_BULK_ORDERS,
  deliveryBulkGroupKey,
  deliveryBulkRecoveryInput,
  type DeliveryBulkDraftInput,
  type DeliveryBulkDraftResult,
  type DeliveryBulkIssue,
  type DeliveryBulkPreview,
  type DeliveryBulkRecoveryInput,
} from "@/services/order-to-cash/delivery-bulk-intake.contracts"

const issueCopy: Record<DeliveryBulkIssue, readonly [string, string]> = {
  FORMAT: ["Check the required columns", "Vérifiez les colonnes requises"],
  QUANTITY: ["Invalid quantity", "Quantité invalide"],
  CUSTOMER: ["Customer unavailable for this site", "Client indisponible pour ce site"],
  ITEM: ["Item unavailable for delivery", "Article indisponible pour la livraison"],
  UNIT: ["Unit differs from the catalog", "Unité différente du catalogue"],
  DUPLICATE_ITEM: ["Item appears twice in this order", "Article répété dans cette commande"],
  UNASSIGNED_ROW: ["Order reference or customer code missing or invalid", "Référence de commande ou code client manquant ou invalide"],
}

type PendingDraft = DeliveryBulkDraftInput | DeliveryBulkRecoveryInput

export function TradeDeliveryBulkIntake({ locationId, locale, organizationId, actorId, intakeEnabled = true, openFromNavigation = false }: {
  locationId: string; locale: "en" | "fr"; organizationId?: string; actorId?: string; intakeEnabled?: boolean; openFromNavigation?: boolean
}) {
  const fr = locale === "fr"
  const t = (en: string, french: string) => fr ? french : en
  const [text, setText] = useState("")
  const [preview, setPreview] = useState<DeliveryBulkPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [exclusionReasons, setExclusionReasons] = useState<Record<number, string>>({})
  const [reviewChanged, setReviewChanged] = useState(false)
  const [pending, setPending] = useState<PendingDraft[]>([])
  const [saved, setSaved] = useState<Record<string, DeliveryBulkDraftResult>>({})
  const [saveFailed, setSaveFailed] = useState(false)
  const [missingReceipt, setMissingReceipt] = useState(false)
  const [storageFailed, setStorageFailed] = useState(false)
  const [initialized, setInitialized] = useState(false)
  const active = useRef(false)
  const storageKey = organizationId && actorId ? `stoquify:delivery-bulk:${JSON.stringify([organizationId, actorId, locationId])}` : null

  useEffect(() => {
    try {
      const json = storageKey && sessionStorage.getItem(storageKey)
      if (json) {
        const commands: unknown = JSON.parse(json)
        if (!Array.isArray(commands) || commands.length > MAX_DELIVERY_BULK_ORDERS)
          throw new Error("Invalid delivery draft recovery data")
        const recovered = commands.map(command => deliveryBulkRecoveryInput.parse(command))
        if (recovered.some(command => command.locationId !== locationId)) throw new Error("Invalid delivery site in recovery data")
        setPending(recovered)
      }
    } catch { setStorageFailed(true) }
    finally { setInitialized(true) }
  }, [locationId, storageKey])

  function storePending(commands: PendingDraft[]) {
    if (storageKey) {
      if (commands.length) sessionStorage.setItem(storageKey, JSON.stringify(commands.map(({ commandId, locationId }) => ({ commandId, locationId }))))
      else sessionStorage.removeItem(storageKey)
    }
    setPending(commands)
  }

  async function reviewOrders() {
    if (active.current || !text.trim() || pending.length) return
    active.current = true
    setFailed(false)
    setBusy(true)
    try {
      const exclusions = Object.entries(exclusionReasons).filter(([, reason]) => reason.trim())
        .map(([line, reason]) => ({ line: Number(line), reason }))
      const response = await previewDeliveryBulkIntakeAction({ text, locationId, ...(exclusions.length ? { exclusions } : {}) })
      if (response.success && response.data) {
        setPreview(response.data)
        setReviewChanged(false)
      } else setFailed(true)
    } catch { setFailed(true) }
    finally { active.current = false; setBusy(false) }
  }

  const ready = preview?.orders.filter(order => order.ready && order.priceRevision && !saved[deliveryBulkGroupKey(order)]) ?? []

  async function saveDrafts(commands: PendingDraft[]) {
    if (active.current || !initialized || storageFailed || !commands.length) return
    active.current = true
    setBusy(true)
    setSaveFailed(false)
    setMissingReceipt(false)
    try { storePending(commands) }
    catch {
      setStorageFailed(true)
      active.current = false
      setBusy(false)
      return
    }
    let outstanding = [...commands]
    for (const command of commands) {
      try {
        const response = "text" in command ? await createReviewedDeliveryBulkDraftAction(command)
          : await recoverReviewedDeliveryBulkDraftAction(command)
        if (response.success) {
          const receipt = response.data
          if (receipt) setSaved(previous => ({ ...previous, ["text" in command ? deliveryBulkGroupKey(command) : receipt.orderId]: receipt }))
          else setMissingReceipt(true)
          outstanding = outstanding.filter(row => row.commandId !== command.commandId)
          storePending(outstanding)
        } else setSaveFailed(true)
      } catch { setSaveFailed(true) }
    }
    active.current = false
    setBusy(false)
  }

  function startDrafts() {
    if (reviewChanged || failed || pending.length || !preview?.draftCreationEnabled) return
    void saveDrafts(ready.flatMap(order => order.priceRevision ? [{ text, locationId,
      reference: order.reference, customerCode: order.customerCode, commandId: crypto.randomUUID(),
      expectedPriceRevision: order.priceRevision,
      exclusions: order.rows.flatMap(row => row.exclusionReason ? [{ line: row.line, reason: row.exclusionReason }] : []),
    }] : []))
  }

  if (!intakeEnabled && !pending.length && !Object.keys(saved).length && !storageFailed && !missingReceipt) return null

  return <details open={!intakeEnabled || openFromNavigation || undefined} className="rounded-lg border border-[var(--dash-border)] p-4">
    <summary className="cursor-pointer font-semibold">{t("Review pasted orders", "Vérifier des commandes collées")}</summary>
    {intakeEnabled && <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); void reviewOrders() }} aria-busy={busy}>
      <label className="grid gap-2" htmlFor="bulk-delivery-orders">{t("Tab-separated order table", "Tableau des commandes séparé par tabulations")}
        <textarea id="bulk-delivery-orders" aria-describedby="bulk-delivery-format" rows={6} spellCheck={false}
          className="w-full rounded-md border border-[var(--dash-border)] bg-[var(--dash-surface)] p-2 font-mono text-sm"
          maxLength={MAX_DELIVERY_BULK_BYTES} disabled={busy || pending.length > 0} value={text} onChange={event => {
            setText(event.target.value)
            setPreview(null)
            setFailed(false)
            setExclusionReasons({})
            setReviewChanged(false)
          }} />
      </label>
      <p id="bulk-delivery-format" className="text-sm">
        {t("Keep the header and paste up to 200 lines and 40 orders for the selected site.", "Conservez l’en-tête et collez jusqu’à 200 lignes et 40 commandes pour le site sélectionné.")}
        <code className="block break-all">{DELIVERY_BULK_HEADER.replaceAll("\t", " · ")}</code>
      </p>
      <Button type="submit" variant="outline" disabled={busy || pending.length > 0 || !text.trim()}>{t("Review orders", "Vérifier les commandes")}</Button>
    </form>}
    {failed && <p role="alert" className="mt-3">{t("Review failed. Check the table format and selected site, then retry.", "Échec de la vérification. Vérifiez le format du tableau et le site sélectionné, puis réessayez.")}</p>}
    {preview && <section className="mt-4 space-y-3" aria-label={t("Order review", "Vérification des commandes")}>
      <p role="status">{t("Orders ready for review", "Commandes prêtes à être vérifiées")} {preview.orders.filter(order => order.ready).length} / {preview.orders.length}</p>
      {!!preview.unassigned.length && <ul aria-label={t("Unassigned rows", "Lignes non affectées")}>
        {preview.unassigned.map(row => <li key={row.line}>
          {t("Line", "Ligne")} {row.line} · {issueCopy.UNASSIGNED_ROW[fr ? 1 : 0]}
        </li>)}
      </ul>}
      {preview.orders.map(order => <details className="border-t border-[var(--dash-border)] pt-2" key={JSON.stringify([order.customerCode, order.reference])}>
        <summary className="cursor-pointer break-words">
          {order.reference} · {order.customerName ?? order.customerCode} · {order.ready ? t("Ready", "Prête") : t("On hold", "Bloquée")}
        </summary>
        <ul className="ml-4 mt-2 space-y-1 text-sm">
          {order.rows.map(row => <li key={row.line} className="break-words">
            {t("Line", "Ligne")} {row.line} · {row.sku} · {row.quantity} {row.unit}
            {row.unitPrice !== undefined && ` · ${row.unitPrice} ${preview.currency}`}
            {!!row.issues.length && ` · ${row.issues.map(issue => issueCopy[issue][fr ? 1 : 0]).join(", ")}`}
            {row.exclusionReason && <p>{t("Excluded", "Exclue")} · {row.exclusionReason}</p>}
            {preview.draftCreationEnabled && row.issues.length > 0 && <label className="mt-1 grid gap-1">
              {t(`Reason to exclude line ${row.line} (optional)`, `Motif d’exclusion de la ligne ${row.line} (facultatif)`)}
              <Input value={exclusionReasons[row.line] ?? ""} maxLength={200} disabled={busy || pending.length > 0} onChange={event => {
                setExclusionReasons(reasons => ({ ...reasons, [row.line]: event.target.value }))
                setReviewChanged(true)
              }} />
            </label>}
          </li>)}
        </ul>
      </details>)}
      {reviewChanged && <Button type="button" variant="outline" disabled={busy || pending.length > 0} onClick={() => void reviewOrders()}>
        {t("Review again with exclusions", "Relancer la vérification avec les exclusions")}
      </Button>}
      {preview.draftCreationEnabled && ready.length > 0 && <Button type="button"
        disabled={!initialized || busy || reviewChanged || failed || storageFailed || pending.length > 0} onClick={startDrafts}>
        {ready.length === 1 ? t("Create delivery draft", "Créer le brouillon de livraison")
          : t(`Create ${ready.length} delivery drafts`, `Créer ${ready.length} brouillons de livraison`)}
      </Button>}
    </section>}
    {storageFailed && <p role="alert" className="mt-3">{t("Draft recovery is unavailable in this browser. Check delivery history before creating more drafts.",
      "La récupération des brouillons est indisponible dans ce navigateur. Vérifiez l’historique avant de créer d’autres brouillons.")}</p>}
    {saveFailed && <p role="alert" className="mt-3">{t("Some drafts could not be confirmed. Retry the same requests or check delivery history before reviewing again.",
      "Certains brouillons n’ont pas pu être confirmés. Réessayez les mêmes demandes ou vérifiez l’historique avant de relancer la vérification.")}</p>}
    {missingReceipt && <p role="status" className="mt-3">{t("One or more requests have no draft receipt. Paste those orders again to review them.",
      "Une ou plusieurs demandes n’ont aucun reçu de brouillon. Collez à nouveau ces commandes pour les vérifier.")}</p>}
    {pending.length > 0 && <section aria-label={t("Pending drafts", "Brouillons en attente")} className="mt-3 space-y-2">
      <p>{t("Pending requests", "Demandes en attente")} {pending.length}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy || storageFailed} onClick={() => void saveDrafts(pending)}>{t("Retry pending drafts", "Réessayer les brouillons en attente")}</Button>
        {intakeEnabled && <Button type="button" variant="outline" disabled={busy || storageFailed} onClick={() => {
          try { storePending([]); setPreview(null); setSaveFailed(false) }
          catch { setStorageFailed(true) }
        }}>{t("Clear pending requests after checking history", "Effacer les demandes après vérification de l’historique")}</Button>}
      </div>
    </section>}
    {Object.keys(saved).length > 0 && <ul className="mt-3 space-y-1" aria-label={t("Delivery drafts created", "Brouillons de livraison créés")}>
      {Object.values(saved).map(receipt => <li key={receipt.orderId}>
        <a className="underline" href={`/${locale}/dashboard/sales/deliveries?${new URLSearchParams({ site: locationId, order: receipt.orderId })}`}>{receipt.orderNumber}</a>
      </li>)}
    </ul>}
  </details>
}
