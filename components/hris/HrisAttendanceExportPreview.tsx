"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ProtectedActionResponse } from "@/services/_shared/protect"
import {
  ATTENDANCE_EXPORT_MAPPING_HEADER,
  ATTENDANCE_EXPORT_PREVIEW_HEADER,
  type AttendanceExportIssue,
  type AttendanceExportPreview,
} from "@/services/hris/attendance-export-preview.contracts"

const issues: Record<AttendanceExportIssue, readonly [string, string]> = {
  FORMAT: ["Invalid row format", "Format de ligne invalide"],
  WORK_DATE: ["Invalid local work date", "Date de travail locale invalide"],
  MISSING_MAPPING: ["No employee mapping", "Correspondance salarié manquante"],
  AMBIGUOUS_MAPPING: ["Ambiguous employee mapping", "Correspondance salarié ambiguë"],
  EMPLOYEE_UNAVAILABLE: ["Employee unavailable for this site and date", "Salarié indisponible pour ce site et cette date"],
  DUPLICATE_RECORD: ["Duplicate source record", "Enregistrement source en double"],
  DUPLICATE_EMPLOYEE_DATE: ["Duplicate employee and work date", "Salarié et date de travail en double"],
  MINUTES: ["Attendance minutes do not reconcile", "Minutes de présence incohérentes"],
  ROSTER_UNAVAILABLE: ["Reviewed roster unavailable", "Planning validé indisponible"],
  ROSTER_MINUTES: ["Scheduled minutes differ from the roster", "Minutes prévues différentes du planning"],
}

export function HrisAttendanceExportPreview({ locale, request }: {
  locale: "en" | "fr"
  request: (value: { siteCode: string; timezone: string; sourceCsv: string; mappingCsv: string }) => Promise<ProtectedActionResponse<AttendanceExportPreview>>
}) {
  const fr = locale === "fr"
  const t = (english: string, french: string) => fr ? french : english
  const [preview, setPreview] = useState<AttendanceExportPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const values = new FormData(event.currentTarget)
    setPreview(null)
    setError(false)
    setBusy(true)
    try {
      const result = await request({ siteCode: String(values.get("siteCode") ?? ""), timezone: String(values.get("timezone") ?? ""),
        sourceCsv: String(values.get("sourceCsv") ?? ""), mappingCsv: String(values.get("mappingCsv") ?? "") })
      if (result.success) setPreview(result.data)
      else setError(true)
    } catch { setError(true) }
    finally { setBusy(false) }
  }

  return <details className="m-4 space-y-3 rounded border p-3">
    <summary className="cursor-pointer font-semibold">{t("Review mapped attendance export", "Vérifier un export de présences avec correspondances")}</summary>
    <p className="text-sm">{t("Preview a synthetic daily CSV using the work date in the site's timezone.", "Prévisualisez un CSV quotidien de test avec la date de travail dans le fuseau horaire du site.")}</p>
    <form onSubmit={submit} onChange={() => { setPreview(null); setError(false) }} aria-busy={busy}>
      <fieldset disabled={busy} className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="grid gap-1">{t("Site code", "Code du site")}<Input required name="siteCode" maxLength={100}/></label>
          <label className="grid gap-1">{t("Timezone", "Fuseau horaire")}<Input required name="timezone" maxLength={80}/></label>
        </div>
        <label className="grid gap-1">{t("Employee mapping CSV", "CSV des correspondances salariés")}
          <code className="break-all text-xs">{ATTENDANCE_EXPORT_MAPPING_HEADER}</code>
          <textarea name="mappingCsv" required rows={4} maxLength={64_000} spellCheck={false} className="dashboard-control w-full min-w-0 rounded border p-2 font-mono text-sm" />
        </label>
        <label className="grid gap-1">{t("Daily attendance CSV", "CSV des présences quotidiennes")}
          <code className="break-all text-xs">{ATTENDANCE_EXPORT_PREVIEW_HEADER}</code>
          <textarea name="sourceCsv" required rows={6} maxLength={262_144} spellCheck={false} className="dashboard-control w-full min-w-0 rounded border p-2 font-mono text-sm" />
        </label>
        <Button type="submit" variant="outline">{busy ? t("Checking attendance…", "Vérification des présences…") : t("Preview attendance", "Prévisualiser les présences")}</Button>
      </fieldset>
    </form>
    {error && <p role="alert">{t("Review failed. Check access, the supplied site and both CSV formats.", "Échec de la vérification. Vérifiez l’accès, le site et le format des deux CSV.")}</p>}
    {preview && <section className="space-y-2" aria-label={t("Attendance preview", "Aperçu des présences")}>
      <p role="status">{t("Rows ready for review", "Lignes prêtes à être vérifiées")} {preview.rows.filter(row => row.observation).length} / {preview.rows.length}</p>
      <ul className="space-y-1 text-sm">
        {preview.rows.map(row => <li key={row.line} className="break-words">
          {t("Line", "Ligne")} {row.line} · {row.externalEmployeeId} · {row.employeeNumber ?? "—"} · {row.workDate}
          {row.observation && ` · ${t("Planned / worked / absent / overtime", "Prévues / travaillées / absences / heures supplémentaires")}: ${row.observation.scheduledMinutes} / ${row.observation.workedMinutes} / ${row.observation.absenceMinutes} / ${row.observation.overtimeMinutes} min`}
          {!!row.issues.length && ` · ${row.issues.map(issue => issues[issue][fr ? 1 : 0]).join(", ")}`}
        </li>)}
      </ul>
    </section>}
  </details>
}
