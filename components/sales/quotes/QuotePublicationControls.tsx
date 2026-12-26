"use client"

import { useEffect, useRef, useState } from "react"
import { Download, Link2, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { runQuotePublicationAction } from "@/actions/order-to-cash/trade-quote-publication.actions"
import type { WorkbenchQuote } from "@/services/order-to-cash/trade-quote-workbench.types"
import s from "./quotes.module.css"

type Props = {
  quote: WorkbenchQuote
  locale: "en" | "fr"
  busy: boolean
  setBusy: (v: boolean) => void
  done: (message: string) => Promise<void>
}
type Operation = "ISSUE" | "REVOKE" | "VERIFY" | "PDF_EN" | "PDF_FR"

function downloadPdf(bytes: string, filename: string) {
  const buffer = Uint8Array.from(atob(bytes), char => char.charCodeAt(0))
  const link = document.createElement("a")
  link.href = URL.createObjectURL(new Blob([buffer], { type: "application/pdf" }))
  link.download = filename
  try { link.click() } finally { window.setTimeout(() => URL.revokeObjectURL(link.href), 1000) }
}

export function QuotePublicationControls({ quote, locale, busy, setBusy, done }: Props) {
  const t = (en: string, fr: string) => locale === "fr" ? fr : en
  const issuer = quote.publication === "ISSUER"
  const [issued, setIssued] = useState(!!quote.publicationIssued)
  const [verified, setVerified] = useState(false)
  const [confirm, setConfirm] = useState<"ISSUE" | "REVOKE">()
  const [evidence, setEvidence] = useState("")
  const [matched, setMatched] = useState(false)
  const [secret, setSecret] = useState("")
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState(false)
  const pending = useRef(false)
  const generation = useRef(0)
  const credential = useRef<HTMLTextAreaElement>(null)
  const canVerify = matched && /^[A-Za-z0-9_-]{6,64}$/.test(evidence)

  function clearSecret() {
    setSecret("")
    setVisible(false)
  }
  useEffect(() => {
    if (visible) credential.current?.focus()
  }, [visible])
  useEffect(() => {
    if (!secret) return
    const timer = window.setTimeout(clearSecret, 60_000)
    return () => window.clearTimeout(timer)
  }, [secret])
  useEffect(() => {
    function hide() {
      generation.current++
      clearSecret()
      setMatched(false)
      setEvidence("")
      setConfirm(undefined)
      if (pending.current) setFailed(true)
    }
    const visibility = () => { if (document.hidden) hide() }
    document.addEventListener("visibilitychange", visibility)
    window.addEventListener("pagehide", hide)
    return () => {
      generation.current++
      document.removeEventListener("visibilitychange", visibility)
      window.removeEventListener("pagehide", hide)
      if (pending.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }, [setBusy])

  async function run(operation: Operation) {
    if (busy || pending.current || document.hidden || failed) return
    if (operation === "VERIFY" ? issuer || !canVerify : !issuer) return
    if ((operation === "ISSUE" || operation === "REVOKE") && confirm !== operation) return
    if ((operation === "PDF_EN" || operation === "PDF_FR" || operation === "REVOKE") && !issued) return
    const { quoteId, version, locationId } = quote
    const epoch = generation.current
    pending.current = true
    setBusy(true)
    setConfirm(undefined)
    setMatched(false)
    setEvidence("")
    try {
      const result = await runQuotePublicationAction({ quoteId, version, locationId, operation,
        ...(operation === "VERIFY" && { confirmed: true, evidence }) })
      if (epoch !== generation.current || document.hidden) return
      if (!result.success) {
        if (result.status === 401 || result.status === 403) {
          clearSecret()
          return await done(t("Access changed. Check your permissions.", "Les droits ont changé. Vérifiez vos accès."))
        }
        throw new Error()
      }
      const data = result.data
      if (operation === "ISSUE" && data.kind === "issued") {
        setIssued(true)
        setSecret(data.url)
      } else if (operation === "VERIFY" && data.kind === "verified") {
        setVerified(true)
        setSecret(data.proof)
      } else if (operation === "REVOKE" && data.kind === "revoked") {
        await done(t("Buyer link revoked.", "Lien du client révoqué."))
      } else if ((operation === "PDF_EN" || operation === "PDF_FR") && data.kind === "pdf") {
        downloadPdf(data.bytes, quoteId + "-v" + version + (operation === "PDF_EN" ? "-en.pdf" : "-fr.pdf"))
      } else throw new Error()
    } catch {
      if (epoch === generation.current) {
        clearSecret()
        setFailed(true)
      }
    } finally {
      if (pending.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }

  return <section className={s.callout}>
    <h3>{issuer ? t("Buyer access", "Accès du client") : t("In-person verification", "Vérification en personne")} · V{quote.version}</h3>
    {failed ? <p role="alert">{t("Action unconfirmed. Refresh the quote to check its status before continuing.",
      "Action non confirmée. Actualisez le devis pour vérifier son état avant de continuer.")}</p> : <>
      {secret && <>
        <p role="status">{issuer
          ? t("Give the link only to this buyer. It lasts up to 15 minutes. The reviewer provides a separate code.",
            "Remettez le lien à ce client uniquement. Il est valable 15 minutes au maximum. Le valideur fournit un code séparé.")
          : t("Give this code to the buyer in person, separately from the link. It lasts up to 5 minutes.",
            "Remettez ce code au client en personne, séparément du lien. Il est valable 5 minutes au maximum.")}</p>
        <small>{t("Cleared from this screen after 60 seconds or when you leave the tab.",
          "Effacement de cet écran après 60 secondes ou dès que vous quittez l’onglet.")}</small>
        {visible && <label>{issuer ? t("Buyer link", "Lien du client") : t("Verification code", "Code de vérification")}
          <textarea ref={credential} className={s.credential} value={secret} readOnly spellCheck={false} autoComplete="off" rows={issuer ? 3 : 2}
            onFocus={e => e.currentTarget.select()} />
        </label>}
        <div className={s.actions}>
          {!visible && <Button className={s.primary} onClick={() => setVisible(true)}>{issuer
            ? t("Show buyer link", "Afficher le lien du client") : t("Show verification code", "Afficher le code de vérification")}</Button>}
          <Button variant="outline" onClick={clearSecret}>{t("Clear", "Effacer")}</Button>
        </div>
      </>}
      {issuer && !secret && (confirm ? <>
        <p>{confirm === "ISSUE"
          ? t("A new link cancels any existing link, code and buyer session. Nothing is sent automatically.",
            "Un nouveau lien annule les liens, codes et sessions du client en cours. Aucun envoi automatique.")
          : t("Cancel this buyer’s access? Copies of the PDF already downloaded will remain.",
            "Annuler l’accès du client ? Les copies du PDF déjà téléchargées resteront disponibles.")}</p>
        <div className={s.actions}>
          <Button disabled={busy} className={s.primary} onClick={() => void run(confirm)}>
            {confirm === "ISSUE" ? t("Confirm new link", "Confirmer le nouveau lien") : t("Confirm revocation", "Confirmer la révocation")}
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => setConfirm(undefined)}>{t("Cancel", "Annuler")}</Button>
        </div>
      </> : <>
        <p>{issued ? t("The PDFs contain the approved terms. A new link keeps the same version.",
          "Les PDF reprennent les conditions validées. Un nouveau lien conserve la même version.")
          : t("Create a private link to prepare both non-fiscal PDFs. The buyer also needs an in-person check.",
            "Créez un lien privé pour préparer les deux PDF non fiscaux. L’identité du client doit aussi être vérifiée en personne.")}</p>
        <div className={s.actions}>
          <Button className={issued ? undefined : s.primary} variant={issued ? "outline" : "default"}
            disabled={busy} onClick={() => setConfirm("ISSUE")}><Link2 size={16} aria-hidden />
            {issued ? t("Replace link", "Remplacer le lien") : t("Create buyer link", "Créer le lien du client")}
          </Button>
          {issued && <Button variant="outline" disabled={busy} onClick={() => setConfirm("REVOKE")}>
            {t("Revoke link", "Révoquer le lien")}</Button>}
        </div>
      </>)}
      {issuer && issued && !confirm && <div className={s.actions}>
        {(["EN", "FR"] as const).map(lang => <Button key={lang} variant="outline" disabled={busy}
          onClick={() => void run(lang === "EN" ? "PDF_EN" : "PDF_FR")}><Download size={16} aria-hidden />PDF ({lang})</Button>)}
      </div>}
      {!issuer && !verified && <>
        <label>{t("Check reference", "Référence du contrôle")}
          <input value={evidence} maxLength={64} pattern={"[A-Za-z0-9_\\-]{6,64}"} autoComplete="off" spellCheck={false}
            placeholder="CHECK-123" disabled={busy} onChange={e => { setEvidence(e.target.value); setMatched(false) }} />
          <small>{t("Use 6–64 letters (A–Z), digits, hyphens or underscores. Never enter ID numbers or personal details.",
            "Utilisez 6 à 64 lettres (A–Z), chiffres, tirets ou tirets bas. Ne saisissez aucun numéro de pièce ni renseignement personnel.")}</small>
        </label>
        <label className={s.attestation}><input type="checkbox" checked={matched} disabled={busy} onChange={e => setMatched(e.target.checked)} />
          <span>{t("I checked the buyer’s ID in person and confirmed it matches this customer.",
            "J’ai vérifié la pièce d’identité en personne et confirmé qu’elle correspond à ce client.")} <b>{quote.customerName}</b></span>
        </label>
        <div className={s.actions}>
          <Button disabled={busy || !canVerify} className={s.primary} onClick={() => void run("VERIFY")}>
            <ShieldCheck size={16} aria-hidden />{t("Create verification code", "Créer le code de vérification")}</Button>
        </div>
      </>}
      {!issuer && verified && !secret && <p role="status">{t("Code cleared. If needed, ask the seller to replace the link and repeat the check.",
        "Code effacé. Si nécessaire, demandez au vendeur de remplacer le lien et recommencez le contrôle.")}</p>}
    </>}
  </section>
}
