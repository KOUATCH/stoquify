"use client"

import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { listPendingCustomerReceiptCreditsAction } from "@/actions/finance/customer-receipt-credit.actions"
import { Button } from "@/components/ui/button"

type Rows = NonNullable<Awaited<ReturnType<typeof listPendingCustomerReceiptCreditsAction>>["data"]>["rows"]
export function CustomerReceiptCreditQueue({ organizationId, userId, locale }: { organizationId: string; userId: string; locale: string }) {
  const fr = locale === "fr", title = fr ? "Crédits clients à approuver" : "Customer credits awaiting approval"
  const [rows, setRows] = useState<Rows | null>(null), [open, setOpen] = useState(false), [error, setError] = useState(false)
  const [after, setAfter] = useState<string | null>(null), [nextCursor, setNextCursor] = useState<string | null>(null)
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])
  async function load(cursor: string | null = null) {
    const index = ++request.current
    setRows(null); setError(false); setNextCursor(null); setAfter(cursor)
    try {
      const res = await listPendingCustomerReceiptCreditsAction({ organizationId, userId, ...(cursor ? { after: cursor } : {}) })
      if (index !== request.current) return
      if (!res.success || res.data.organizationId !== organizationId || res.data.userId !== userId) throw new Error()
      setRows(res.data.rows); setNextCursor(res.data.nextCursor)
    } catch { if (index === request.current) setError(true) }
  }
  return <section aria-label={title} className="mx-4 my-3 space-y-3">
    <Button type="button" variant="outline" className="h-auto min-h-11 whitespace-normal" aria-expanded={open} onClick={() => {
      if (open) { request.current++; setRows(null); setError(false) } else void load()
      setOpen(!open)
    }}>{title}</Button>
    {open && <div className="space-y-2 rounded-md border border-[var(--dash-border)] p-3">
      {error ? <p role="alert">{fr ? "Impossible de charger les crédits à approuver." : "Pending customer credits could not be loaded."}</p>
        : !rows ? <p role="status">{fr ? "Chargement…" : "Loading…"}</p> : rows.length === 0 ?
          <p>{fr ? "Aucun crédit client en attente." : "No customer credits await approval."}</p> :
          <ul className="space-y-2">{rows.map(row => <li key={row.creditId}>
            <Link prefetch={false} className="inline-flex min-h-11 items-center break-words underline" href={`/${fr ? "fr" : "en"}/dashboard/finance/receivables/history?${new URLSearchParams({customerId:row.customerId,selected:row.documentId})}`}>
              {row.documentNumber} · {row.receiptReference} · {row.originalCredit} {row.currency}
            </Link>
          </li>)}</ul>}
      <div className="flex flex-wrap gap-2">
        {(rows || error) && <Button type="button" variant="outline" onClick={() => void load(after)}>{fr ? "Actualiser les crédits" : "Refresh credits"}</Button>}
        {after && <Button type="button" variant="outline" onClick={() => void load()}>{fr ? "Première page" : "First page"}</Button>}
        {rows && nextCursor && <Button type="button" variant="outline" onClick={() => void load(nextCursor)}>{fr ? "Crédits suivants" : "Next credits"}</Button>}
      </div>
    </div>}
  </section>
}
