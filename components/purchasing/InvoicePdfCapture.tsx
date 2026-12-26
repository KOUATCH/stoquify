"use client"

import { useEffect, useRef, useState } from "react"
import { z } from "zod"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { invoicePreparationCaptureSchema } from "@/services/purchasing/invoice-preparation-contracts"

const captureEndpoint = "/api/purchasing/invoice-captures"
const maxPdfBytes = 5 * 1024 * 1024
const sourceSchema = z.record(z.object({ page: z.number().int().positive() })).optional()
const optionalText = z.string().max(240).optional()
const suggestionSchema = invoicePreparationCaptureSchema.extend({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,191}$/),
  documentReference: z.string().min(1).max(1000),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  header: z.object({
    invoiceNumber: optionalText, invoiceDate: optionalText, dueDate: optionalText,
    currency: optionalText, poReference: optionalText, subtotal: optionalText,
    tax: optionalText, total: optionalText, sources: sourceSchema,
  }),
  lines: z.array(z.object({
    description: z.string().max(240), quantity: optionalText, unitCost: optionalText,
    taxRate: optionalText, taxAmount: optionalText, discount: optionalText,
    freight: optionalText, supplierItemCode: optionalText, goodsReceiptLineId: optionalText,
    sources: sourceSchema,
  })).max(100),
  warnings: z.array(z.string().max(240)).max(100),
}).strip()

export type InvoicePdfSuggestion = z.infer<typeof suggestionSchema>

const captureCopy = {
  en: {
    title: "Read an invoice PDF",
    suggestions: "PDF suggestions",
    file: "Supplier invoice PDF",
    help: "Use a text-based PDF up to 5 MiB from an eligible supplier. Scans and other formats can be entered manually below.",
    chooseSupplier: "Select a supplier to read its invoice PDF.",
    read: "Read PDF",
    reading: "Reading the PDF…",
    invalid: "Choose a PDF file no larger than 5 MiB.",
    failed: "The PDF could not be read. Try again or enter the invoice manually below.",
    unavailable: "PDF capture is unavailable for this supplier or session. You can still enter the invoice manually if you have access.",
    apply: "Use PDF suggestions",
    ready: "Check the suggestions against the PDF before reviewing the invoice.",
    warning: "Some values need attention. Check the original PDF and complete the missing fields, or switch to manual entry.",
    noLines: "No invoice lines were found. Enter the invoice manually below.",
    missingTotals: "The subtotal, tax and total could not be read from the PDF. Enter the invoice manually below.",
    currencyMismatch: "The PDF currency differs from the workspace currency.",
    open: "Download retained PDF",
    manual: "Switch to manual entry",
    manualHelp: "Switching clears the PDF suggestions and restores any previous manual entries.",
    receipt: "Match a receipt line",
    unmatched: "Select a receipt line",
    resolve: "Match every PDF line to a receipt before reviewing, or switch to manual entry.",
    originalTotal: "Total shown on PDF",
    originalPO: "PO reference shown on PDF",
    sourcePage: (page: number) => `Suggested from PDF page ${page}`,
  },
  fr: {
    title: "Lire une facture PDF",
    suggestions: "Suggestions du PDF",
    file: "Facture fournisseur PDF",
    help: "Utilisez un PDF avec du texte, de 5 Mio maximum, provenant d’un fournisseur admissible. Les documents numérisés et les autres formats peuvent être saisis ci-dessous.",
    chooseSupplier: "Sélectionnez un fournisseur pour lire sa facture PDF.",
    read: "Lire le PDF",
    reading: "Lecture du PDF…",
    invalid: "Choisissez un fichier PDF de 5 Mio maximum.",
    failed: "Le PDF n’a pas pu être lu. Réessayez ou saisissez la facture ci-dessous.",
    unavailable: "La lecture PDF est indisponible pour ce fournisseur ou cette session. La saisie manuelle reste possible si vous y avez accès.",
    apply: "Utiliser les suggestions du PDF",
    ready: "Comparez les suggestions au PDF avant de vérifier la facture.",
    warning: "Certaines valeurs doivent être vérifiées. Consultez le PDF d’origine et complétez les champs manquants ou passez à la saisie manuelle.",
    noLines: "Aucune ligne de facture n’a été trouvée. Saisissez la facture ci-dessous.",
    missingTotals: "Le sous-total, la taxe et le total n’ont pas pu être lus dans le PDF. Saisissez la facture ci-dessous.",
    currencyMismatch: "La devise du PDF diffère de celle de l’espace de travail.",
    open: "Télécharger le PDF conservé",
    manual: "Passer à la saisie manuelle",
    manualHelp: "La saisie manuelle efface les suggestions du PDF et rétablit la saisie précédente.",
    receipt: "Associer une ligne de réception",
    unmatched: "Sélectionner une ligne de réception",
    resolve: "Associez chaque ligne du PDF à une réception avant la vérification ou passez à la saisie manuelle.",
    originalTotal: "Total indiqué sur le PDF",
    originalPO: "Référence de commande indiquée sur le PDF",
    sourcePage: (page: number) => `Suggestion de la page ${page} du PDF`,
  },
}

export function invoicePdfCaptureCopy(locale: string) {
  return locale === "fr" ? captureCopy.fr : captureCopy.en
}

function readSuggestion(value: unknown): InvoicePdfSuggestion | null {
  const parsed = suggestionSchema.safeParse(value)
  if (!parsed.success) return null
  const data = parsed.data
  const url = new URL(data.documentReference, window.location.origin)
  if (url.origin !== window.location.origin || url.pathname !== `${captureEndpoint}/${data.id}/document` || url.search || url.hash || url.username || url.password) return null
  return { ...data, documentReference: url.href }
}

export function InvoicePdfCapture({ supplierId, currency, locale, disabled, onApply }: {
  supplierId: string
  currency: string
  locale: string
  disabled: boolean
  onApply: (value: InvoicePdfSuggestion) => void
}) {
  const copy = invoicePdfCaptureCopy(locale)
  const [selection, setSelection] = useState<{ file: File; requestKey: string } | null>(null)
  const [suggestion, setSuggestion] = useState<InvoicePdfSuggestion | null>(null)
  const [status, setStatus] = useState("")
  const [reading, setReading] = useState(false)
  const inFlight = useRef<AbortController | null>(null)
  useEffect(() => () => inFlight.current?.abort(), [])

  function selectFile(file?: File) {
    setSuggestion(null)
    setSelection(null)
    if (file && (!/\.pdf$/i.test(file.name) || (file.type && file.type !== "application/pdf") || file.size === 0 || file.size > maxPdfBytes)) {
      setStatus(copy.invalid)
      return
    }
    setStatus("")
    if (file) setSelection({ file, requestKey: crypto.randomUUID() })
  }

  async function readPdf() {
    if (!selection || !supplierId || disabled || inFlight.current) return
    const controller = new AbortController()
    inFlight.current = controller
    setReading(true)
    setStatus("")
    setSuggestion(null)
    try {
      const body = new FormData()
      body.set("file", selection.file)
      body.set("supplierId", supplierId)
      body.set("requestKey", selection.requestKey)
      const response = await fetch(captureEndpoint, { method: "POST", body, signal: controller.signal })
      const result = await response.json()
      if (controller.signal.aborted) return
      const value = response.ok && result?.success === true ? readSuggestion(result.data) : null
      if (value) setSuggestion(value)
      else setStatus([401, 403, 404].includes(response.status) ? copy.unavailable : copy.failed)
    } catch {
      if (!controller.signal.aborted) setStatus(copy.failed)
    } finally {
      if (!controller.signal.aborted) setReading(false)
      inFlight.current = null
    }
  }

  const wrongCurrency = Boolean(suggestion?.header.currency && currency && suggestion.header.currency !== currency)
  const missingTotals = Boolean(suggestion && !(suggestion.header.subtotal && suggestion.header.tax && suggestion.header.total))
  const statusMessage = wrongCurrency ? copy.currencyMismatch : !suggestion?.lines.length ? copy.noLines : missingTotals ? copy.missingTotals : copy.ready
  return <section aria-labelledby="invoice-pdf-heading" className="space-y-3 rounded-lg border border-[var(--dash-border)] p-3">
    <h3 id="invoice-pdf-heading" className="font-medium">{copy.title}</h3>
    <p id="invoice-pdf-help" className="text-sm text-[var(--dash-text-soft)]">{copy.help}</p>
    {!supplierId && <p className="text-sm">{copy.chooseSupplier}</p>}
    <Label htmlFor="invoice-pdf-capture">{copy.file}</Label>
    <Input id="invoice-pdf-capture" type="file" accept="application/pdf,.pdf" aria-describedby="invoice-pdf-help" disabled={disabled || reading || !supplierId} onChange={event => selectFile(event.target.files?.[0])} />
    <Button type="button" variant="outline" disabled={disabled || reading || !selection || !supplierId} onClick={() => void readPdf()}>{copy.read}</Button>
    {reading && <p role="status">{copy.reading}</p>}
    {status && <p role="alert" className="text-sm">{status}</p>}
    {suggestion && <div className="space-y-2 text-sm">
      <p role="status">{statusMessage}</p>
      {!!suggestion.warnings.length && <p>{copy.warning}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <a href={suggestion.documentReference} className="underline">{copy.open}</a>
        <Button type="button" disabled={disabled || wrongCurrency || missingTotals || !suggestion.lines.length} onClick={() => onApply(suggestion)}>{copy.apply}</Button>
      </div>
    </div>}
  </section>
}
