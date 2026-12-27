import Link from "next/link"
import { redirect } from "next/navigation"

import { approveProviderSetupAction, getProviderSetupDataAction, proposeProviderSetupAction } from "@/actions/payments/provider-setup.actions"
import { localizePath, pickLocale } from "@/i18n/routing"
import { providerSetupPath } from "@/services/payments/provider-setup.service"

const copy = {
  en: {
    title: "Payment provider setup", back: "Back to Modules", propose: "Propose settlement setup",
    description: "Set up a payment provider for reconciliation using approved settlement evidence and an independent review.",
    noDrafts: "There are no eligible pending settlement accounts to configure.", error: "Provider setup could not be loaded for this role.",
    provider: "Provider and payment rail", select: "Select an option", settlement: "Settlement ledger account", suspense: "Suspense ledger account",
    reference: "Masked settlement reference", hash: "Settlement evidence SHA-256 digest", date: "Effective from (today or earlier, UTC)",
    proposeButton: "Submit for review", review: "Review the original settlement evidence and compare it with these details.",
    attest: "I verified the original settlement evidence and the provider, rail and ledger mappings shown here.", approve: "Approve setup",
    needsReviewer: "A different authorized operator must review this proposal.", unavailable: "Ledger account unavailable",
    approved: "Settlement setup was approved. Recheck readiness in Modules.",
    freshAuth: "Sign in again before submitting or approving provider setup.", failed: "The setup could not be saved. Refresh and review the provider and ledger details.",
  },
  fr: {
    title: "Configuration du prestataire de paiement", back: "Retour aux modules", propose: "Proposer la configuration du règlement",
    description: "Configurez un prestataire pour le rapprochement à partir des justificatifs de règlement et d’une vérification indépendante.",
    noDrafts: "Aucun compte de règlement en attente ne peut être configuré.", error: "Votre rôle ne peut pas charger la configuration du prestataire.",
    provider: "Prestataire et réseau de paiement", select: "Sélectionnez une option", settlement: "Compte comptable de règlement", suspense: "Compte comptable d’attente",
    reference: "Référence de règlement masquée", hash: "Empreinte SHA-256 du justificatif de règlement", date: "En vigueur à partir du (au plus tard aujourd’hui, UTC)",
    proposeButton: "Soumettre pour vérification", review: "Vérifiez le justificatif de règlement original et comparez-le aux informations ci-dessous.",
    attest: "J’ai vérifié le justificatif original, le prestataire, le réseau et les comptes comptables indiqués.", approve: "Approuver la configuration",
    needsReviewer: "Une autre personne autorisée doit vérifier cette proposition.", unavailable: "Compte comptable indisponible",
    approved: "La configuration a été approuvée. Vérifiez à nouveau l’état du module.",
    freshAuth: "Reconnectez-vous avant de soumettre ou d’approuver la configuration du prestataire.", failed: "La configuration a échoué. Actualisez la page et vérifiez le prestataire et les comptes comptables.",
  },
}

const field = "w-full rounded-lg border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] px-3 py-2 text-[var(--dash-text)]"
const panel = "space-y-4 rounded-lg border border-[var(--dash-border-subtle)] bg-[var(--dash-surface)] p-5"
const submit = "dashboard-button-create min-h-10 rounded-lg px-4 py-2 text-sm font-semibold"

export default async function ProviderSetupPage({ params, searchParams }: {
  params: Promise<{ locale: string }>
  searchParams?: Promise<{ result?: string }>
}) {
  const locale = pickLocale((await params).locale)
  const t = copy[locale]
  const result = (await searchParams)?.result
  const data = await getProviderSetupDataAction()
  const error = result === "reauth" ? t.freshAuth : result === "failed" ? t.failed : null

  async function propose(form: FormData) {
    "use server"
    const response = await proposeProviderSetupAction({
      settlementId: form.get("settlementId"), settlementLedgerId: form.get("settlementLedgerId"), suspenseLedgerId: form.get("suspenseLedgerId"),
      maskedReference: form.get("maskedReference"), evidenceHash: form.get("evidenceHash"), effectiveFrom: form.get("effectiveFrom"),
    })
    const suffix = response.success ? "" : `?result=${response.code === "FRESH_AUTH_REQUIRED" ? "reauth" : "failed"}`
    redirect(localizePath(providerSetupPath + suffix, locale))
  }

  async function approve(form: FormData) {
    "use server"
    const response = await approveProviderSetupAction({
      settlementId: form.get("settlementId"), proposalHash: form.get("proposalHash"), reviewed: form.get("reviewed") === "on",
    })
    const suffix = response.success ? "" : `?result=${response.code === "FRESH_AUTH_REQUIRED" ? "reauth" : "failed"}`
    redirect(localizePath(providerSetupPath + suffix, locale))
  }

  const accounts = data.data?.accounts ?? []
  const accountLabel = (account: (typeof accounts)[number]) => `${account.code} ${locale === "fr" ? account.nameFr || account.nameEn : account.nameEn}${account.currency ? ` (${account.currency})` : ""}`
  const drafts = data.data?.candidates.filter((row) => row.canPropose) ?? []
  const reviews = data.data?.candidates.filter((row) => row.proposal) ?? []

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <Link className="underline" href={localizePath("/dashboard/settings/modules", locale)}>{t.back}</Link>
      <h1 className="text-2xl font-semibold">{t.title}</h1>
      <p className="text-[var(--dash-text-soft)]">{t.description}</p>
      {error && <p role="alert">{error}</p>}
      {!data.success && <p role="alert">{t.error}</p>}
      {data.success && drafts.length === 0 && reviews.length === 0 && <p role="status">{t.noDrafts}</p>}

      {drafts.length > 0 && (
        <section className={panel}>
          <h2 className="text-lg font-semibold">{t.propose}</h2>
          <form action={propose} className="space-y-3">
            <label className="block text-sm">{t.provider}
              <select className={field} name="settlementId" defaultValue="" required>
                <option value="" disabled>{t.select}</option>
                {drafts.map((row) => <option key={row.id} value={row.id}>{row.providerCode} · {row.railCode} · {row.railType} · {row.currency}</option>)}
              </select>
            </label>
            <label className="block text-sm">{t.settlement}
              <select className={field} name="settlementLedgerId" defaultValue="" required>
                <option value="" disabled>{t.select}</option>
                {accounts.filter((account) => account.type === "ASSET" && account.normalBalance === "DEBIT").map((account) => <option key={account.id} value={account.id}>{accountLabel(account)}</option>)}
              </select>
            </label>
            <label className="block text-sm">{t.suspense}
              <select className={field} name="suspenseLedgerId" defaultValue="" required>
                <option value="" disabled>{t.select}</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{accountLabel(account)}</option>)}
              </select>
            </label>
            <label className="block text-sm">{t.reference}<input className={field} name="maskedReference" placeholder="****1234" maxLength={8} pattern={"\\*{4}[0-9]{4}"} autoComplete="off" required /></label>
            <label className="block text-sm">{t.hash}<input className={field} name="evidenceHash" minLength={64} maxLength={64} pattern="[0-9a-fA-F]{64}" autoComplete="off" required /></label>
            <label className="block text-sm">{t.date}<input className={field} name="effectiveFrom" type="date" max={new Date().toISOString().slice(0, 10)} required /></label>
            <button className={submit} type="submit">{t.proposeButton}</button>
          </form>
        </section>
      )}

      {reviews.map((row) => {
        const proposal = row.proposal!
        const settlement = accounts.find((account) => account.id === proposal.settlementLedgerId)
        const suspense = accounts.find((account) => account.id === proposal.suspenseLedgerId)
        return (
          <section className={panel} key={row.id}>
            <h2 className="text-lg font-semibold">{row.providerCode} · {row.railCode} · {row.railType} · {row.currency}</h2>
            {row.approved ? <p role="status">{t.approved}</p> : <p>{t.review}</p>}
            <dl className="space-y-2 text-sm">
              <div><dt className="font-semibold">{t.settlement}</dt><dd>{settlement ? accountLabel(settlement) : t.unavailable}</dd></div>
              <div><dt className="font-semibold">{t.suspense}</dt><dd>{suspense ? accountLabel(suspense) : t.unavailable}</dd></div>
              <div><dt className="font-semibold">{t.reference}</dt><dd>{proposal.maskedReference}</dd></div>
              <div><dt className="font-semibold">{t.hash}</dt><dd className="break-all font-mono">{proposal.evidenceHash}</dd></div>
              <div><dt className="font-semibold">{t.date}</dt><dd><time dateTime={proposal.effectiveFrom}>{proposal.effectiveFrom}</time></dd></div>
            </dl>
            {row.canApprove && settlement && suspense ? (
              <form action={approve} className="space-y-3">
                <input type="hidden" name="settlementId" value={row.id} />
                <input type="hidden" name="proposalHash" value={proposal.proposalHash} />
                <label className="flex items-start gap-2 text-sm"><input name="reviewed" type="checkbox" required />{t.attest}</label>
                <button type="submit" className={submit}>{t.approve}</button>
              </form>
            ) : !row.approved && !row.canApprove && <p>{t.needsReviewer}</p>}
          </section>
        )
      })}
    </div>
  )
}
