// Exercise the actual acknowledgement buttons without opening a system print dialog.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

async function capture(page, button) {
  // printRecord creates, populates and prints the frame in one synchronous click.
  // Intercept only the off-screen frame, before the app gets its contentWindow.
  const tap = await page.evaluateHandle(() => {
    const body = document.body
    const append = body.appendChild
    const prints = []
    body.appendChild = function (child) {
      const node = append.call(this, child)
      if (node instanceof HTMLIFrameElement && node.getAttribute("aria-hidden") === "true") {
        const target = node.contentWindow
        target.print = () => {
          const doc = target.document
          if (doc.querySelector("input,select,button,form,textarea,script,iframe,[src],[href]") ||
              doc.querySelectorAll("h1").length !== 1 || doc.querySelectorAll("li").length !== 1) {
            throw new Error("Expected a single read-only acknowledgement")
          }
          const facts = [...doc.querySelectorAll("dt")].map(dt => [dt.textContent, dt.nextElementSibling.textContent])
          prints.push({ lang: doc.documentElement.lang, title: doc.querySelector("h1").textContent,
            facts: Object.fromEntries(facts), text: doc.body.textContent, html: doc.documentElement.outerHTML })
          target.dispatchEvent(new target.Event("afterprint"))
        }
      }
      return node
    }
    return { prints, restore: () => { delete body.appendChild } }
  })
  try {
    await button.click()
    const prints = await tap.evaluate(t => t.prints)
    assert.equal(prints.length, 1, "Each print click must produce one isolated document")
    return prints[0]
  } finally {
    await tap.evaluate(t => t.restore())
    await tap.dispose()
  }
}

async function checkPrints(page, locale, output) {
  const url = new URL(require("./commercial-agent-fixture.cjs").target())
  const id = /^\/stoquify_commercial_agent_test_(f00[89][a-f0-9]{4,28})$/.exec(url.pathname)?.[1]
  assert(id && url.host === "127.0.0.1:55485" && ["en", "fr"].includes(locale))
  const expected = path.resolve(__dirname, "../../.next/agent-changes-proof/commercial-agents-verification", "phase" + id[3] + "-" + id)
  assert(!path.relative(expected, fs.realpathSync.native(output)))
  assert.equal(new URL(page.url()).origin, "http://127.0.0.1:38487")
  const fr = locale === "fr"
  const name = fr ? "Imprimer l’accusé de réception" : "Print acknowledgement"
  const preview = await page.context().browser().newPage({ javaScriptEnabled: false, offline: true })
  try {
    for (const kind of ["dispatch", "settlement"]) {
      const ref = "PILOT-" + kind.toUpperCase()
      const summary = page.locator("summary:visible").filter({ hasText: new RegExp("^" + ref + " · ") })
      const details = summary.locator("..")
      if (!await details.evaluate(node => node.open)) await summary.click()
      const button = details.getByRole("button", { name, exact: true })
      const slip = await capture(page, button)
      const copy = await capture(page, button)
      assert(slip.html === copy.html, "Reprint changed the recorded evidence")
      assert.equal(slip.lang, locale)
      assert(slip.title.includes(" · " + ref + " · Pilot Agent · "))
      for (const value of ["PILOT-AGENT", "PILOT-DISPATCH", "PILOT-001", "BL-071",
        fr ? "La vérification des paiements se fait séparément." : "Payment verification is handled separately."]) {
        assert(slip.text.includes(value), "Missing print evidence for " + value)
      }
      const fact = (en, french) => slip.facts[fr ? french : en]
      if (kind === "dispatch") {
        assert(slip.title.endsWith(fr ? "Marchandises encore confiées" : "Goods still outstanding"))
        assert(!slip.text.includes("PILOT-SETTLEMENT"))
        assert.equal(fact("Issue acknowledgement", "Confirmation de remise"), "SIGNED-71")
        assert.match(fact("Quantity", "Quantité"), /^100(?:\.0+)? /)
        assert.match(fact("In agent custody", "Confié à l’agent"), /^1(?:\.0+)? /)
      } else {
        assert(slip.title.endsWith(fr ? "Approuvé" : "Approved"))
        assert.equal(fact("Existing cash receipt reference", "Référence du reçu de caisse existant"), "PILOT-RECEIPT")
        assert.match(fact("Reported sales total", "Montant des ventes déclaré"), fr ? /^37\s500,00 XAF$/ : /^37,500\.00 XAF$/)
        assert.match(fact("Counted cash", "Espèces comptées"), fr ? /^36\s500,00 XAF$/ : /^36,500\.00 XAF$/)
      }
      await preview.setContent("<!doctype html>" + slip.html)
      const pdf = await preview.pdf({ format: "A4", margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" } })
      assert.equal(pdf.subarray(0, 5).toString(), "%PDF-")
      fs.writeFileSync(path.join(expected, "print-" + kind + "-" + locale + ".pdf"), pdf, { flag: "wx", mode: 0o600 })
    }
  } finally {
    await preview.close()
  }
}

module.exports = { checkPrints }
