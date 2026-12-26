import { ReceiptText } from "lucide-react"
import { redirect } from "next/navigation"
import { approveExpenseAccrualAction, listExpenseAccrualsAction, previewExpenseAccrualAction, submitExpenseAccrualAction } from "@/actions/accounting/expense-accrual.actions"
import { stepUpWithPasswordAction } from "@/actions/security/step-up-auth.actions"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { canUsePermission, type RbacContext } from "@/lib/security/rbac"
import { observeModuleAccess } from "@/services/modules/module-entitlement.service"
import { AccountingLinkButton, AccountingMessage, AccountingPageShell, AccountingPanel } from "../_components/accounting-ui"
import { routeByKey, withAccountingSurfaceAccess } from "../accounting-route-access"

const copy = {
  en: {
    title: "Expense accruals", accounting: "Accounting",
    description: "Submit and approve unpaid operating expenses supported by source evidence. Approval posts an accrual to the general ledger.",
    submit: "Submit for review", review: "Expense review", reference: "Expense reference", descriptionLabel: "Description",
    amount: "Amount", date: "Expense date", digest: "Evidence SHA-256", empty: "No expenses have been submitted.",
    declareUnpaid: "This operating expense is unpaid, excludes tax, and has no supplier invoice or other posting.",
    verifyEvidence: "I checked the evidence and verified that this expense is still unpaid and unrecorded.",
    approve: "Approve and post", pending: "Pending approval", posted: "Posted", journal: "Journal entry", submitted: "Expense submitted for independent review.",
    postingComplete: "Expense approved and posted.", older: "Older expenses", newest: "Newest expenses",
    fresh: "Verify your password and review the expense again before posting.", password: "Password", verify: "Verify password",
    verified: "Password verified. Review the evidence again, then approve the expense.", stepUpError: "Password verification failed. Try again.",
    failed: "The expense action could not be completed.",
    reviewExpense: "Review expense", postingPlan: "Posting plan", period: "Period", postingRule: "Posting rule",
    debit: "Debit", credit: "Credit", closeReview: "Close review",
  },
  fr: {
    title: "Charges à payer", accounting: "Comptabilité",
    description: "Soumettez et approuvez les charges d’exploitation impayées appuyées par un justificatif. L’approbation comptabilise la charge à payer au grand livre.",
    submit: "Soumettre pour revue", review: "Revue des charges", reference: "Référence de la charge", descriptionLabel: "Description",
    amount: "Montant", date: "Date de la charge", digest: "Empreinte SHA-256 du justificatif", empty: "Aucune charge n’a été soumise.",
    declareUnpaid: "Cette charge d’exploitation est impayée, hors taxe et sans facture fournisseur ni écriture existante.",
    verifyEvidence: "J’ai vérifié le justificatif et confirmé que cette charge est toujours impayée et non comptabilisée.",
    approve: "Approuver et comptabiliser", pending: "En attente d’approbation", posted: "Comptabilisée", journal: "Écriture comptable", submitted: "Charge soumise pour revue indépendante.",
    postingComplete: "Charge approuvée et comptabilisée.", older: "Charges précédentes", newest: "Charges récentes",
    fresh: "Vérifiez votre mot de passe, puis examinez à nouveau la charge avant de la comptabiliser.", password: "Mot de passe", verify: "Vérifier le mot de passe",
    verified: "Mot de passe vérifié. Vérifiez à nouveau le justificatif avant d’approuver la charge.", stepUpError: "La vérification du mot de passe a échoué. Réessayez.",
    failed: "L’action sur la charge n’a pas pu aboutir.",
    reviewExpense: "Examiner la charge", postingPlan: "Plan d’écriture", period: "Période", postingRule: "Règle d’écriture",
    debit: "Débit", credit: "Crédit", closeReview: "Fermer la revue",
  },
}

const route = "/dashboard/accounting/expenses"
type ExpenseQuery = { after?: string; error?: string; notice?: string; verify?: string; review?: string }
type Props = { params: Promise<{ locale: string }>; searchParams?: Promise<ExpenseQuery> }

function resultPath(locale: "en" | "fr", query: ExpenseQuery, key: "error" | "notice", message: string, options?: { verify?: boolean; review?: boolean }) {
  const search = new URLSearchParams({ [key]: message })
  if (options?.verify) search.set("verify", "1")
  if (options?.review && query.review) search.set("review", query.review)
  if (query.after) search.set("after", query.after)
  return `/${locale}${route}?${search.toString()}`
}

async function ExpenseAccrualPageImpl({ params, searchParams }: Props, context: RbacContext) {
  const locale = (await params).locale === "fr" ? "fr" : "en"
  const t = copy[locale]
  const query = await searchParams ?? {}
  const canCreate = canUsePermission(context, "accounting.journal.create")
  const canPost = canUsePermission(context, "accounting.journal.post")
  const [result, write] = await Promise.all([
    listExpenseAccrualsAction({ after: query.after }),
    canCreate || canPost ? observeModuleAccess({
      organizationId: context.orgId, userId: context.userId, actorPermissions: context.permissions, moduleSlug: "accounting",
      surfaceType: "page", surface: "accounting-expenses", accessIntent: "write", mode: "enforce", audit: false,
    }) : null,
  ])
  const data = result.success ? result.data : null
  const review = query.review && canPost && write?.allowed ? await previewExpenseAccrualAction({ draftId: query.review }) : null
  const reviewed = review?.success ? review.data : null
  const reviewError = review && !review.success ? (locale === "fr" ? t.failed : review.error) : undefined
  const loadError = result.success ? undefined : t.failed
  const formatAmount = (amount: string, currency: string) => new Intl.NumberFormat(locale, { style: "currency", currency, minimumFractionDigits: 2 }).format(Number(amount))
  const accountLabel = (entry: { code: string; nameEn: string; nameFr: string | null }) => `${entry.code} · ${locale === "fr" ? entry.nameFr || entry.nameEn : entry.nameEn}`

  async function submit(form: FormData) {
    "use server"
    const response = await submitExpenseAccrualAction({
      reference: form.get("reference"), description: form.get("description"), amount: form.get("amount"),
      expenseDate: form.get("expenseDate"), evidenceDigest: form.get("evidenceDigest"), unpaidOperatingExpense: form.get("unpaid") === "on",
    })
    redirect(response.success ? resultPath(locale, query, "notice", t.submitted) : resultPath(locale, query, "error", locale === "fr" ? t.failed : response.error))
  }

  async function approve(form: FormData) {
    "use server"
    const response = await approveExpenseAccrualAction({ draftId: form.get("draftId"), reviewHash: form.get("reviewHash"), planHash: form.get("planHash"), verifiedUnpaidAndUnrecorded: form.get("unpaid") === "on" })
    if (!response.success && response.code === "FRESH_AUTH_REQUIRED") redirect(resultPath(locale, query, "error", t.fresh, { verify: true, review: true }))
    redirect(response.success ? resultPath(locale, query, "notice", t.postingComplete) : resultPath(locale, query, "error", locale === "fr" ? t.failed : response.error, { review: true }))
  }

  async function verifyPassword(form: FormData) {
    "use server"
    const response = await stepUpWithPasswordAction({ password: form.get("password") })
    redirect(response.success ? resultPath(locale, query, "notice", t.verified, { review: true }) : resultPath(locale, query, "error", t.stepUpError, { verify: true, review: true }))
  }

  return (
    <AccountingPageShell eyebrow={t.accounting} title={t.title} description={t.description} icon={ReceiptText}>
      <AccountingMessage error={query.error ?? reviewError ?? loadError} notice={query.notice} />
      {query.verify === "1" && canPost && write?.allowed && (
        <AccountingPanel title={t.verify}>
          <form action={verifyPassword} className="flex flex-wrap items-end gap-3 p-5">
            <label className="space-y-2"><span>{t.password}</span><Input name="password" type="password" autoComplete="current-password" maxLength={1024} required /></label>
            <Button type="submit">{t.verify}</Button>
          </form>
        </AccountingPanel>
      )}
      {reviewed && (
        <AccountingPanel id="expense-review" title={`${t.reviewExpense} ${reviewed.reference}`} description={reviewed.description}
          actions={<AccountingLinkButton href={query.after ? `${route}?after=${encodeURIComponent(query.after)}` : route} variant="outline">{t.closeReview}</AccountingLinkButton>}>
          <div className="space-y-4 p-5">
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div><dt>{t.amount}</dt><dd>{formatAmount(reviewed.plan.amount, reviewed.plan.currency)}</dd></div>
              <div><dt>{t.date}</dt><dd><time dateTime={reviewed.plan.entryDate}>{reviewed.plan.entryDate}</time></dd></div>
              <div className="sm:col-span-2"><dt>{t.digest}</dt><dd className="break-all font-mono">{reviewed.evidenceDigest}</dd></div>
            </dl>
            <div className="space-y-3 rounded-lg border border-[var(--dash-border-subtle)] p-4">
              <h3 className="font-semibold">{t.postingPlan}</h3>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div><dt>{t.debit}</dt><dd>{accountLabel(reviewed.plan.debitLine.account)}</dd></div>
                <div><dt>{t.credit}</dt><dd>{accountLabel(reviewed.plan.creditLine.account)}</dd></div>
                <div><dt>{t.period}</dt><dd>{reviewed.plan.period.name}</dd></div>
                <div><dt>{t.journal}</dt><dd>{accountLabel(reviewed.plan.journal)}</dd></div>
                <div><dt>{t.postingRule}</dt><dd>{reviewed.plan.rule.code} · <time dateTime={reviewed.plan.rule.updatedAt}>{reviewed.plan.rule.updatedAt.slice(0, 10)}</time></dd></div>
              </dl>
            </div>
            {query.verify !== "1" && <form action={approve} className="grid justify-items-start gap-3">
              <input name="draftId" type="hidden" value={reviewed.id} />
              <input name="reviewHash" type="hidden" value={reviewed.reviewHash} />
              <input name="planHash" type="hidden" value={reviewed.planHash} />
              <label className="flex items-start gap-3"><input name="unpaid" type="checkbox" required className="mt-1" />{t.verifyEvidence}</label>
              <Button type="submit">{t.approve}</Button>
            </form>}
          </div>
        </AccountingPanel>
      )}
      {data?.currency && canCreate && write?.allowed && (
        <AccountingPanel title={t.submit}>
          <form action={submit} className="grid gap-4 p-5 sm:grid-cols-2">
            <label className="space-y-2"><span>{t.reference}</span><Input name="reference" maxLength={80} required /></label>
            <label className="space-y-2"><span>{t.descriptionLabel}</span><Input name="description" maxLength={160} required /></label>
            <label className="space-y-2"><span>{t.amount} ({data.currency})</span><Input name="amount" inputMode="decimal" maxLength={15} required /></label>
            <label className="space-y-2"><span>{t.date}</span><Input name="expenseDate" type="date" max={new Date().toISOString().slice(0, 10)} required /></label>
            <label className="space-y-2 sm:col-span-2"><span>{t.digest}</span><Input name="evidenceDigest" spellCheck={false} maxLength={64} minLength={64} required /></label>
            <label className="flex items-start gap-3 sm:col-span-2"><input name="unpaid" type="checkbox" required className="mt-1" />{t.declareUnpaid}</label>
            <Button type="submit" className="w-fit">{t.submit}</Button>
          </form>
        </AccountingPanel>
      )}
      {data && (
        <AccountingPanel title={t.review}>
          {data.rows.length ? <ul className="divide-y divide-[var(--dash-border-subtle)]">
            {data.rows.map(expense => <li key={expense.id} className="space-y-3 p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="font-semibold">{expense.reference}</h3>
                <p>{expense.approval ? t.posted : t.pending}</p>
              </div>
              <p>{expense.description}</p>
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div><dt className="text-[var(--dash-text-soft)]">{t.amount}</dt><dd>{formatAmount(expense.amount, expense.currency)}</dd></div>
                <div><dt className="text-[var(--dash-text-soft)]">{t.date}</dt><dd><time dateTime={expense.expenseDate}>{expense.expenseDate}</time></dd></div>
                <div className="sm:col-span-2"><dt className="text-[var(--dash-text-soft)]">{t.digest}</dt><dd className="break-all font-mono">{expense.evidenceDigest}</dd></div>
                {expense.approval && <div><dt className="text-[var(--dash-text-soft)]">{t.journal}</dt><dd>{expense.approval}</dd></div>}
              </dl>
              {!expense.approval && canPost && write?.allowed && expense.makerId !== context.userId && query.review !== expense.id && (
                <AccountingLinkButton href={`${route}?review=${encodeURIComponent(expense.id)}${query.after ? `&after=${encodeURIComponent(query.after)}` : ""}#expense-review`} variant="outline">{t.reviewExpense}</AccountingLinkButton>
              )}
            </li>)}
          </ul> : <p className="p-5">{t.empty}</p>}
          {(query.after || data.next) && <div className="flex flex-wrap gap-3 p-5">
            {query.after && <AccountingLinkButton href={route} variant="outline">{t.newest}</AccountingLinkButton>}
            {data.next && <AccountingLinkButton href={`${route}?after=${encodeURIComponent(data.next)}`} variant="outline">{t.older}</AccountingLinkButton>}
          </div>}
        </AccountingPanel>
      )}
    </AccountingPageShell>
  )
}

export default async function ExpenseAccrualPage(props: Props) {
  const surface = routeByKey("accounting-expenses")
  if (!surface) throw new Error("Missing Expense Accrual route definition")
  return withAccountingSurfaceAccess({ params: props.params, surface, onAllowed: context => ExpenseAccrualPageImpl(props, context) })
}
