"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import type { ProtectedActionResponse } from "@/services/_shared/protect"
import { dashboardPanelClass } from "@/components/dashboard/primitives/command-center-primitives"
import { Button } from "@/components/ui/button"

// A successful command is final. Re-read through the protected action without
// tying the saved result to a route transition or replaying the mutation.
export function useAgentWorkspace<T>(
  initial: T, locale: "en" | "fr", read: () => Promise<ProtectedActionResponse<T>>,
  sameAccess: (next: T) => boolean,
) {
  const router = useRouter()
  const latest = useRef(0)
  const [current, setSnapshot] = useState({ source: initial, data: initial, pending: false, failed: false, recheck: false })
  if (current.source !== initial) {
    const incoming = JSON.stringify(initial)
    if (incoming === JSON.stringify(current.data)) {
      setSnapshot({ ...current, source: initial })
    } else if (incoming === JSON.stringify(current.source)) {
      // A session renewal can replay the page from before a protected read.
      // Only a fresh read can distinguish a replay from a genuine reversal.
      setSnapshot({ ...current, source: initial, recheck: !current.failed })
    } else {
      setSnapshot({ source: initial, data: initial, pending: false, failed: false, recheck: false })
    }
  }
  const workspace = current.data

  const refresh = useCallback(async () => {
    const request = ++latest.current
    setSnapshot(previous => sameAccess(previous.source) ? { ...previous, pending: true } : previous)
    try {
      const result = await read()
      if (request !== latest.current) return
      if (result.success && sameAccess(result.data)) {
        setSnapshot(previous => previous.pending
          ? { ...previous, data: result.data, pending: false, failed: false, recheck: false } : previous)
        return
      }
      if (result.success || result.status === 401 || result.status === 403) router.refresh()
    } catch {
      // A lost read response must never offer to repeat the previous write.
    }
    if (request === latest.current) {
      setSnapshot(previous => previous.pending ? { ...previous, pending: false, failed: true, recheck: false } : previous)
    }
  }, [read, router, sameAccess])

  useEffect(() => {
    if (current.recheck && !current.pending) void refresh()
  }, [current.recheck, current.pending, refresh])

  const fr = locale === "fr"
  const failure = current.recheck ? (
    <section className={`${dashboardPanelClass} m-4 p-4`} role="status" aria-busy="true">
      {fr ? "Vérification des données enregistrées…" : "Checking the saved records…"}
    </section>
  ) : current.failed ? (
    <section className={`${dashboardPanelClass} m-4 space-y-3 p-4`} aria-busy={current.pending}>
      <p role="alert">{fr
        ? "Impossible d’actualiser les données. Rechargez-les avant de poursuivre. Ne renvoyez pas la dernière opération."
        : "Records could not be refreshed. Reload them before continuing. Do not repeat the last transaction."}</p>
      <Button type="button" variant="outline" className="dashboard-button-secondary min-h-11"
        disabled={current.pending} onClick={refresh}>{fr ? "Recharger les données" : "Reload records"}</Button>
    </section>
  ) : null
  return { workspace, refresh, refreshing: current.pending, failure }
}
