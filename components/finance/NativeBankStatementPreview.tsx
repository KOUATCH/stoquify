"use client"

import { useId, useState, useTransition, type FormEvent } from "react"
import { previewNativeBankStatementAction } from "@/actions/payments/native-bank-statement-preview.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { statementPreviewMaxBytes, statementPreviewSample, type StatementPreviewResult } from "@/services/payments/native-bank-statement-preview-contracts"

const labels = {
  en: {
    title: "Bank statement preview", help: "Use a synthetic XAF CSV to check dates, duplicate references, returns and balance totals. Live bank and mobile-money formats are pending qualification.",
    file: "Synthetic statement CSV", fileHelp: "UTF-8 CSV up to 1 MiB.", download: "Download sample CSV",
    preview: "Preview statement", sample: "Preview sample", pending: "Checking statement…",
    required: "Choose a CSV file.", tooLarge: "Choose a CSV file no larger than 1 MiB.", unavailable: "The preview is unavailable. Check your access or try again.",
    invalid: "The CSV failed validation. Check the synthetic format and balance totals.",
    invalidRow: (row: number) => `CSV row ${row} failed validation. Check the date, reference, amount and return details.`,
    result: "Statement checks passed", transactions: "Transactions", opening: "Opening balance", closing: "Closing balance", net: "Net movement",
    period: "Statement period", rows: "Statement rows", sourceRow: "CSV row", reference: "Reference", date: "Date", direction: "Entry", amount: "Signed amount", returnOf: "Original debit",
    previous: "Previous rows", next: "Next rows", range: (start: number, end: number, count: number) => `${start}–${end} of ${count} rows`,
    directions: { CREDIT: "Credit", DEBIT: "Debit", FEE: "Fee", RETURN: "Return" },
  },
  fr: {
    title: "Aperçu du relevé bancaire", help: "Utilisez un CSV fictif en XAF pour vérifier les dates, les références en double, les retours et les soldes. Les formats réels des banques et du mobile money restent à valider.",
    file: "Relevé CSV fictif", fileHelp: "CSV UTF-8 de 1 Mio maximum.", download: "Télécharger l’exemple CSV",
    preview: "Vérifier le relevé", sample: "Afficher un exemple", pending: "Vérification du relevé…",
    required: "Sélectionnez un fichier CSV.", tooLarge: "Sélectionnez un fichier CSV de 1 Mio maximum.", unavailable: "L’aperçu est indisponible. Vérifiez vos accès ou réessayez.",
    invalid: "Le CSV a échoué à la validation. Vérifiez le format fictif et les soldes.",
    invalidRow: (row: number) => `La ligne ${row} du CSV a échoué à la validation. Vérifiez la date, la référence, le montant et les détails du retour.`,
    result: "Contrôles du relevé réussis", transactions: "Opérations", opening: "Solde d’ouverture", closing: "Solde de clôture", net: "Mouvement net",
    period: "Période du relevé", rows: "Lignes du relevé", sourceRow: "Ligne du CSV", reference: "Référence", date: "Date", direction: "Écriture", amount: "Montant signé", returnOf: "Débit d’origine",
    previous: "Lignes précédentes", next: "Lignes suivantes", range: (start: number, end: number, count: number) => `${start}–${end} sur ${count} lignes`,
    directions: { CREDIT: "Crédit", DEBIT: "Débit", FEE: "Frais", RETURN: "Retour" },
  },
} as const

type Statement = Extract<StatementPreviewResult, { kind: "ready" }>["statement"]
const pageSize = 25

export function NativeBankStatementPreview({ locale }: { locale: "en" | "fr" }) {
  const copy = labels[locale]
  const fileId = useId()
  const [file, setFile] = useState<File | null>(null)
  const [statement, setStatement] = useState<Statement | null>(null)
  const [error, setError] = useState("")
  const [page, setPage] = useState(0)
  const [pending, startTransition] = useTransition()

  function preview(useSample: boolean) {
    setStatement(null)
    setError("")
    setPage(0)
    const input = new FormData()
    if (useSample) input.set("sample", "true")
    else {
      if (!file || file.size === 0) return setError(copy.required)
      if (file.size > statementPreviewMaxBytes) return setError(copy.tooLarge)
      input.set("statement", file)
    }

    startTransition(async () => {
      try {
        const result = await previewNativeBankStatementAction(input)
        if (!result.success) return setError(copy.unavailable)
        const data = result.data
        if (data.kind === "ready") setStatement(data.statement)
        else if (data.kind === "invalid_statement") setError(data.sourceRow ? copy.invalidRow(data.sourceRow) : copy.invalid)
        else setError(data.kind === "file_too_large" ? copy.tooLarge : copy.required)
      } catch {
        setError(copy.unavailable)
      }
    })
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    preview(false)
  }

  const first = page * pageSize
  const rows = statement?.rows.slice(first, first + pageSize) ?? []
  const money = (amount: string) => `${locale === "fr" ? amount.replace(".", ",") : amount} ${statement?.currency}`

  return <main className="min-w-0 space-y-5 text-[var(--dash-text)]">
    <header className="space-y-2">
      <h1 className="text-2xl font-semibold">{copy.title}</h1>
      <p className="text-sm leading-6 text-[var(--dash-text-soft)]">{copy.help}</p>
    </header>
    <form onSubmit={submit} className="dashboard-glass-panel space-y-4 rounded-lg p-4 sm:p-5">
      <div className="space-y-2">
        <Label htmlFor={fileId}>{copy.file}</Label>
        <Input id={fileId} type="file" accept=".csv,text/csv" aria-describedby={`${fileId}-help`} disabled={pending} className="min-h-11"
          onChange={event => { setFile(event.target.files?.[0] ?? null); setStatement(null); setError(""); setPage(0) }} />
        <p id={`${fileId}-help`} className="text-sm text-[var(--dash-text-soft)]">{copy.fileHelp}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending} className="min-h-11">{copy.preview}</Button>
        <Button type="button" variant="outline" disabled={pending} className="min-h-11" onClick={() => preview(true)}>{copy.sample}</Button>
        <a href={`data:text/csv;charset=utf-8,${encodeURIComponent(statementPreviewSample)}`} download="stoquify-synthetic-bank-statement.csv"
          className="inline-flex min-h-11 items-center px-2 text-sm underline">{copy.download}</a>
      </div>
      <p role="status" className={pending ? "text-sm" : "sr-only"}>{pending ? copy.pending : statement ? copy.result : ""}</p>
      {error && <p role="alert" className="text-sm">{error}</p>}
    </form>
    {statement && <section className="dashboard-glass-panel space-y-4 rounded-lg p-4 sm:p-5" aria-label={copy.result}>
      <h2 className="text-lg font-semibold">{copy.result}</h2>
      <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-5">
        <div><dt>{copy.period}</dt><dd className="font-medium">{statement.coverage.start} – {statement.coverage.end}</dd></div>
        <div><dt>{copy.transactions}</dt><dd className="font-medium tabular-nums">{statement.totals.count}</dd></div>
        <div><dt>{copy.opening}</dt><dd className="font-medium tabular-nums">{money(statement.totals.opening)}</dd></div>
        <div><dt>{copy.net}</dt><dd className="font-medium tabular-nums">{money(statement.totals.net)}</dd></div>
        <div><dt>{copy.closing}</dt><dd className="font-medium tabular-nums">{money(statement.totals.closing)}</dd></div>
      </dl>
      <div className="max-w-full overflow-x-auto rounded-md border border-[var(--dash-border-subtle)]" role="region" aria-label={copy.rows} tabIndex={0}>
        <table className="w-full whitespace-nowrap text-sm">
          <thead><tr className="border-b border-[var(--dash-border-subtle)] text-left">
            {[copy.sourceRow, copy.reference, copy.date, copy.direction, copy.amount, copy.returnOf].map(label => <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>)}
          </tr></thead>
          <tbody>{rows.map(row => <tr key={row.sourceRow} className="border-b border-[var(--dash-border-subtle)] last:border-b-0">
            <td className="px-3 py-2">{row.sourceRow}</td><td className="px-3 py-2">{row.transactionId}</td><td className="px-3 py-2">{row.date}</td>
            <td className="px-3 py-2">{row.returnOf ? copy.directions.RETURN : row.direction === "DEBIT" ? copy.directions.DEBIT : row.direction === "FEE" ? copy.directions.FEE : copy.directions.CREDIT}</td>
            <td className="px-3 py-2 tabular-nums">{money(row.signedAmount)}</td><td className="px-3 py-2">{row.returnOf ?? "—"}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {statement.rows.length > pageSize && <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" type="button" disabled={page === 0} onClick={() => setPage(page - 1)} className="min-h-11">{copy.previous}</Button>
        <p role="status" className="text-sm">{copy.range(first + 1, first + rows.length, statement.rows.length)}</p>
        <Button variant="outline" type="button" disabled={first + rows.length >= statement.rows.length} onClick={() => setPage(page + 1)} className="min-h-11">{copy.next}</Button>
      </div>}
    </section>}
  </main>
}
