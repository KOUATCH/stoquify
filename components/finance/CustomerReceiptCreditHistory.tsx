"use client"

import { Button } from "@/components/ui/button"
import type { readCustomerReceiptCreditAction } from "@/actions/finance/customer-receipt-credit.actions"

type View = NonNullable<Awaited<ReturnType<typeof readCustomerReceiptCreditAction>>["data"]>["view"]
export type CreditRow = View["credits"][number]
type Selection = { kind: "approve" | "decline" | "apply" | "reverse"; credit: CreditRow } |
  { kind: "undo"; credit: CreditRow; application: CreditRow["applications"][number] }

const className = "h-auto min-h-11 whitespace-normal"
const operations: Record<string, readonly [string, string]> = {
  DECLINE: ["Declined", "Refusé"], PROPOSE: ["Proposed", "Proposé"], APPROVE: ["Approved", "Approuvé"], APPLY: ["Applied", "Affecté"],
  UNDO: ["Application undone", "Affectation annulée"], REVERSE: ["Receipt reversed", "Encaissement annulé"],
}
export function CustomerReceiptCreditHistory({ rows, locale, locked, start }: {
  rows: CreditRow[]; locale: string; locked: boolean; start: (review: Selection) => void
}) {
  const fr = locale === "fr"
  return <ul className="space-y-3">{rows.map(credit => <li key={credit.id}
    aria-label={credit.receiptReference} className="space-y-2 rounded-md border border-[var(--dash-border)] p-3 text-sm">
    <p className="break-words font-medium">{credit.receiptReference} · {credit.status === "PROPOSED" ? fr ? "En attente d’approbation de la Finance" : "Awaiting Finance approval"
      : credit.status === "DECLINED" ? fr ? "Proposition refusée" : "Proposal declined"
      : credit.status === "REVERSED" ? fr ? "Encaissement annulé" : "Receipt reversed" : fr ? "Approuvé" : "Approved"}</p>
    <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 tabular-nums">
      <dt>{fr ? "Encaissement bancaire" : "Bank receipt"}</dt><dd>{credit.amount} {credit.currency}</dd>
      <dt>{fr ? "Affecté aux factures" : "Allocated to invoices"}</dt><dd>{credit.allocatedAmount} {credit.currency}</dd>
      <dt>{fr ? "Crédit d’origine" : "Original customer credit"}</dt><dd>{credit.originalCredit} {credit.currency}</dd>
      <dt>{fr ? "Crédit disponible" : "Available customer credit"}</dt><dd>{credit.remainingCredit} {credit.currency}</dd>
      <dt>{fr ? "Date d’effet" : "Effective date"}</dt><dd>{credit.effectiveDate}</dd>
    </dl>
    <p className="break-words">{fr ? "Motif" : "Reason"} · {credit.reason}</p>
    <ul aria-label={fr ? "Affectations d’origine" : "Original allocations"}>{credit.allocations.map(line =>
      <li key={line.documentId}>{line.documentNumber} · {line.amount} {credit.currency}</li>)}</ul>
    {credit.status === "PROPOSED" && <p>{fr ? "Une personne de la Finance distincte du demandeur doit approuver cet encaissement." : "Finance approval must come from someone other than the proposer."}</p>}
    {credit.applications.some(a => !a.undone) && <p>{fr ? "Annulez d’abord chaque affectation ultérieure avant d’annuler l’encaissement d’origine." : "Undo each later application before reversing the original receipt."}</p>}
    <ul aria-label={fr ? "Affectations ultérieures" : "Later credit applications"} className="space-y-2">{credit.applications.map(application =>
      <li key={application.id} className="break-words"><p>{application.documentNumber} · {application.amount} {credit.currency} · {application.effectiveDate}
        {application.undone && <> · {fr ? "Affectation annulée" : "Application undone"}</>}</p><p>{application.reason}</p>
        {application.canUndo && <Button className={className} disabled={locked} type="button" variant="outline" onClick={() => start({ kind:"undo", credit, application })}>
          {fr ? "Annuler l’affectation" : "Undo application"}</Button>}</li>)}</ul>
    <details><summary className="cursor-pointer py-2">{fr ? "Historique des décisions" : "Decision history"}</summary>
      <ol className="space-y-1">{credit.history.map((event, i) => <li key={i} className="break-words">
        {operations[event.operation]?.[fr ? 1 : 0] ?? event.operation} · {event.actorName || event.actorId} · {event.effectiveDate} · {event.amount} {credit.currency}{event.reason && <> · {event.reason}</>}
      </li>)}</ol>
    </details>
    <div className="flex flex-wrap gap-2">
      {credit.canApprove && <Button type="button" className={className} disabled={locked} onClick={() => start({kind:"approve",credit})}>{fr ? "Examiner l’approbation du crédit" : "Review credit approval"}</Button>}
      {credit.canDecline && <Button type="button" className={className} disabled={locked} variant="outline" onClick={() => start({ kind: "decline", credit })}>{fr ? "Refuser la proposition" : "Decline proposal"}</Button>}
      {credit.canApply && <Button type="button" className={className} disabled={locked} onClick={() => start({kind:"apply",credit})}>{fr ? "Affecter le crédit client" : "Apply customer credit"}</Button>}
      {credit.canReverse && <Button type="button" className={className} disabled={locked} variant="outline" onClick={() => start({kind:"reverse",credit})}>{fr ? "Annuler l’encaissement d’origine" : "Reverse original receipt"}</Button>}
    </div>
  </li>)}</ul>
}
