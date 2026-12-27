"use client"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"

type Boundary = { asOf: string; recordedThrough: string }

export function ReceivablesSnapshotControls({ boundary, pinned, locale, onChange }: {
  boundary: Boundary
  pinned: boolean
  locale: "en" | "fr"
  onChange: (boundary: Pick<OpenItemsScope, "asOf" | "recordedThrough">) => void
}) {
  const fr = locale === "fr"
  return <details className="w-full text-sm">
    <summary className="w-fit cursor-pointer py-2 font-medium">
      {fr ? "Dates de la situation des créances" : "Receivables snapshot dates"}
    </summary>
    <form className="flex flex-wrap items-end gap-3 py-2" onSubmit={event => {
      event.preventDefault()
      const fields = new FormData(event.currentTarget)
      const utc = (name: string) => new Date(String(fields.get(name)) + "Z").toISOString()
      onChange({ asOf: utc("effective"), recordedThrough: utc("recorded") })
    }}>
      <label className="grid gap-1">{fr ? "Opérations effectives au (UTC)" : "Effective through (UTC)"}
        <Input type="datetime-local" step="0.001" name="effective" required defaultValue={boundary.asOf.slice(0, -1)} />
      </label>
      <label className="grid gap-1">{fr ? "Écritures enregistrées au (UTC)" : "Entries recorded through (UTC)"}
        <Input type="datetime-local" step="0.001" name="recorded" required defaultValue={boundary.recordedThrough.slice(0, -1)} />
      </label>
      <Button type="submit" variant="outline">{fr ? "Afficher cette situation" : "Show this snapshot"}</Button>
      {pinned && <Button type="button" variant="ghost" onClick={() => onChange({ asOf: undefined, recordedThrough: undefined })}>
        {fr ? "Revenir aux soldes actuels" : "Return to current balances"}
      </Button>}
    </form>
  </details>
}
