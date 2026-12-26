(() => {
  "use strict"
  let invitation = location.hash.slice(1)
  history.replaceState(null, "", location.pathname)
  document.addEventListener("DOMContentLoaded", () => {
    let fr = navigator.language.toLowerCase().startsWith("fr")
    let key = "", quote, receipt, deadline, idle, heartbeat, pending, generation = 0
    let busy = false, submitted = false
    const main = document.getElementById("content")
    const language = document.getElementById("language")
    const t = (en, french) => fr ? french : en
    const element = (parent, tag, text, style) => {
      const node = document.createElement(tag)
      if (text) node.textContent = text
      if (style) node.className = style
      parent.append(node)
      return node
    }
    const button = (parent, label, click, style) => {
      const b = element(parent, "button", label, style)
      b.type = "button"
      b.onclick = click
      return b
    }
    const title = text => {
      const heading = element(main, "h1", text)
      heading.tabIndex = -1
      heading.focus()
    }
    const post = async (body, keepalive = false) => {
      const response = await fetch("/api/quote-response", {
        method: "POST", mode: "same-origin", credentials: "same-origin", cache: "no-store", keepalive,
        headers: { "Content-Type": "application/json", "X-Quote-Request": "1", "X-Quote-View": key },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      })
      if (response.status === 403 && body.action === "respond") {
        clear()
        throw new Error("Unavailable")
      }
      if (!response.ok) throw new Error("Unavailable")
      return response.json()
    }
    function clear() {
      generation++
      if (key) void post({ action: "close" }, true).catch(() => {})
      clearTimeout(idle)
      clearTimeout(deadline)
      clearInterval(heartbeat)
      quote = pending = undefined
      key = invitation = ""
      busy = false
      render()
    }
    function activity() {
      if (!key) return
      clearTimeout(idle)
      idle = setTimeout(clear, 120000)
    }
    function unavailable() {
      title(t("Quotation unavailable", "Devis indisponible"))
      element(main, "p", t("Ask the seller for a new link and an in-person check.", "Demandez un nouveau lien et une vérification en personne au vendeur."))
    }
    function verify() {
      title(t("Review your quotation", "Consultez votre devis"))
      element(main, "p", t("Enter the separate code given to you in person. It expires within five minutes.",
        "Saisissez le code reçu séparément en personne. Il expire dans les cinq minutes."))
      const form = element(main, "form")
      const label = element(form, "label", t("Verification code", "Code de vérification"))
      const code = element(label, "input")
      code.type = "password"
      code.autocomplete = "off"
      code.required = true
      code.maxLength = 43
      const error = element(form, "p")
      error.setAttribute("role", "alert")
      const submit = element(form, "button", t("Verify and review", "Vérifier et consulter"), "primary")
      form.onsubmit = async event => {
        event.preventDefault()
        if (busy) return
        const attempt = generation
        busy = true
        language.disabled = submit.disabled = true
        error.textContent = t("Checking…", "Vérification…")
        const proof = code.value.trim()
        code.value = ""
        try {
          const result = await post({ action: "verify", invitation, proof })
          if (attempt !== generation) return
          key = result.viewKey
          invitation = ""
          quote = result.quote
          deadline = setTimeout(clear, result.remaining)
          activity()
          // Check continued authority without extending the grant or the inactivity timer.
          heartbeat = setInterval(async () => {
            if (busy || !key || submitted) return
            try { await post({ action: "read" }) }
            catch { if (!busy && generation === attempt) clear() }
          }, 15000)
          render()
        } catch {
          if (generation === attempt) {
            error.textContent = t("Unable to verify. Check the code or request a new link.",
              "Vérification impossible. Vérifiez le code ou demandez un nouveau lien.")
            code.focus()
          }
        } finally {
          busy = false
          language.disabled = submit.disabled = false
        }
      }
    }
    function summary() {
      const q = quote
      // Format the stored decimal strings just as the PDF does, without rounding XAF.
      const decimal = value => {
        const [whole, fraction] = value.split(".")
        return whole.replace(/\B(?=(\d{3})+(?!\d))/g, fr ? " " : ",") + (fraction ? (fr ? "," : ".") + fraction : "")
      }
      const money = value => decimal(value) + " " + q.currency
      const expiry = new Intl.DateTimeFormat(fr ? "fr-FR" : "en-GB", {
        timeZone: q.timezone, dateStyle: "medium", timeStyle: "medium",
      }).format(new Date(q.expiresAt))
      element(main, "p", q.merchantName + " · " + q.branchName, "merchant")
      title(t("Quotation ", "Devis ") + q.quoteId + " · V" + q.version)
      element(main, "p", t("Valid until ", "Valable jusqu’au ") + expiry + " (" + q.timezone + ")")
      element(main, "p", t("Non-fiscal quotation. Your response creates no order, stock hold or charge.",
        "Devis non fiscal. Votre réponse ne crée ni commande, ni réservation de stock, ni paiement."), "note")
      const row = (parent, label, value, style) => {
        const r = element(parent, "div", "", style || "row")
        element(r, "span", label)
        element(r, "strong", value)
      }
      for (const line of q.lines) {
        const item = element(main, "article")
        row(item, (fr && line.nameFr || line.nameEn) + " · " + line.sku, money(line.total))
        element(item, "small", decimal(line.quantity) + (line.unitSymbol ? " " + line.unitSymbol : "") +
          " × " + money(line.unitPrice) + " · " + decimal(line.taxRate) + " % " +
          (line.taxInclusive ? t("tax included", "TTC") : t("tax excluded", "HT")))
        element(item, "small", t("Net ", "HT ") + money(line.net) + t(" · Tax ", " · Taxe ") + money(line.tax))
      }
      row(main, t("Subtotal", "Sous-total HT"), money(q.subtotal))
      row(main, t("Tax", "Taxe"), money(q.tax))
      row(main, "Total", money(q.total), "row total")
    }
    function details() {
      const q = quote
      if (submitted) {
        title(t("Response unconfirmed", "Réponse non confirmée"))
        element(main, "p", t("Retry this response or check with the seller.", "Réessayez ou contactez le vendeur."))
      } else summary()
      const choices = {
        ACCEPT: t("Accept", "Accepter"), REQUEST_CHANGE: t("Request changes", "Demander des modifications"),
        DECLINE: t("Decline", "Refuser"),
      }
      const actions = element(main, "div", "", "actions")
      if (!pending) {
        for (const [decision, label] of Object.entries(choices)) {
          button(actions, label, () => {
            pending = { action: "respond", decision, commandId: crypto.randomUUID() }
            render()
            main.querySelector(".confirm").focus()
          }, decision === "ACCEPT" ? "primary" : "")
        }
      } else {
        const message = element(actions, "p", choices[pending.decision] + t(" · Confirm this final response for V", " · Confirmer cette réponse définitive pour V") + q.version + "?")
        message.setAttribute("role", "alert")
        const label = submitted ? t("Retry response", "Réessayer") : t("Confirm response", "Confirmer la réponse")
        const confirm = button(actions, label, async () => {
          if (busy) return
          const attempt = generation
          busy = true
          language.disabled = back.disabled = confirm.disabled = true
          try {
            const result = await post(pending)
            if (attempt !== generation) return
            receipt = { id: result.receiptId, version: quote.version, decision: pending.decision }
            clear()
          } catch {
            if (generation !== attempt) return
            // A lost reply may already have committed. Offer only an identical retry.
            submitted = true
            quote = { version: q.version }
            render()
          } finally {
            busy = false
            language.disabled = false
          }
        }, "primary confirm")
        const back = button(actions, t("Back", "Retour"), () => { pending = undefined; render() })
        back.hidden = submitted
      }
      button(main, t("Close securely", "Fermer la session"), clear, "close")
    }
    function render() {
      document.documentElement.lang = fr ? "fr" : "en"
      language.textContent = t("Français", "English")
      main.replaceChildren()
      if (receipt) {
        title(t("Response recorded", "Réponse enregistrée"))
        const outcome = { ACCEPT: t("Accepted", "Accepté"), DECLINE: t("Declined", "Refusé"),
          REQUEST_CHANGE: t("Changes requested", "Modifications demandées") }
        element(main, "p", outcome[receipt.decision] + " · V" + receipt.version)
        element(main, "p", t("Receipt ", "Reçu ") + receipt.id)
      } else if (quote) details()
      else if (/^[A-Za-z0-9_-]{43}$/.test(invitation)) verify()
      else unavailable()
    }
    language.onclick = () => { fr = !fr; render() }
    document.addEventListener("keydown", activity)
    document.addEventListener("pointerdown", activity)
    const hide = () => {
      receipt = undefined
      if (key || busy || !invitation) clear()
      else { const input = main.querySelector("input"); if (input) input.value = "" }
    }
    document.addEventListener("visibilitychange", () => { if (document.hidden) hide() })
    window.addEventListener("pagehide", hide)
    window.addEventListener("offline", hide)
    render()
  })
})()
