// Used by the local readiness runner after it prepares the fixture and signs in both actors.
const assert = require("node:assert/strict")
const { database, organizationId, evidence, evidenceHash } = require("./prepare-rds-local-provider-setup.cjs")

const route = "/en/dashboard/settings/modules/provider-setup"
const timeout = 90_000
const providerHeading = `${evidence.providerCode} · ${evidence.providerCode} · BANK_TRANSFER · XAF`
const expectedReview = ["521 Bank", "471900 Synthetic bank suspense (XAF)", evidence.maskedReference, evidenceHash, evidence.effectiveFrom]

async function verifyActor(page, origin, actorId, role) {
  const response = await page.request.get(`${origin}/api/me/permissions`, { timeout, maxRedirects: 0 })
  assert.equal(response.status(), 200, `Current ${role} session required`)
  const identity = await response.json()
  assert.equal(identity.organizationId, organizationId, `Wrong workspace for ${role}`)
  assert.equal(identity.userId, actorId, `Wrong local ${role} account`)
  assert.ok(identity.roles.some(grant => grant.code === role), `Expected retained ${role} role`)
  assert.ok(identity.permissions.includes("payments.provider-account.manage"), `Explicit provider setup permission required for ${role}`)
}

function approvalPanel(page) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: providerHeading, exact: true }) })
}

async function waitForOutcome(page, expected, stage) {
  const error = page.getByRole("alert").filter({ hasText: /Sign in again|setup could not be saved|Provider setup could not be loaded/ })
  await expected.or(error).first().waitFor({ state: "visible", timeout })
  assert.ok(await expected.isVisible(), `${stage} needs a fresh session or the server rejected the setup`)
}

async function openSetup(page, origin) {
  const response = await page.goto(`${origin}${route}`, { waitUntil: "domcontentloaded", timeout })
  assert.ok(response?.ok() && new URL(page.url()).origin === origin && new URL(page.url()).pathname === route, "Wrong provider setup route")
  await page.getByRole("heading", { name: "Payment provider setup", exact: true }).waitFor({ state: "visible", timeout })
}

async function approvePreparedLocalProvider({ baseURL, requesterPage, reviewerPage, fixture }) {
  const endpoint = new URL(baseURL)
  assert.ok(endpoint.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname), "Local application origin required")
  assert.ok(fixture.database === database && fixture.organizationId === organizationId && ["prepared", "proposed", "approved"].includes(fixture.state), "Review the local provider fixture first")
  assert.equal(fixture.evidenceHash, evidenceHash, "Local provider fixture digest differs")
  assert.deepEqual(fixture.evidence, evidence, "Local provider fixture scope differs")
  assert.notEqual(requesterPage.context(), reviewerPage.context(), "Separate signed-in browser contexts required")
  const origin = endpoint.origin

  await verifyActor(requesterPage, origin, evidence.requesterId, "admin")
  await verifyActor(reviewerPage, origin, evidence.reviewerId, "super_admin")

  if (fixture.state === "prepared") {
    await openSetup(requesterPage, origin)
    await requesterPage.locator('select[name="settlementId"]').selectOption(evidence.settlementId, { timeout })
    await requesterPage.locator('select[name="settlementLedgerId"]').selectOption(evidence.settlementLedgerId, { timeout })
    await requesterPage.locator('select[name="suspenseLedgerId"]').selectOption(evidence.suspenseLedgerId, { timeout })
    await requesterPage.locator('input[name="maskedReference"]').fill(evidence.maskedReference)
    await requesterPage.locator('input[name="evidenceHash"]').fill(evidenceHash)
    await requesterPage.locator('input[name="effectiveFrom"]').fill(evidence.effectiveFrom)
    await requesterPage.getByRole("button", { name: "Submit for review", exact: true }).click()
    await waitForOutcome(requesterPage, approvalPanel(requesterPage).getByText("A different authorized operator must review this proposal.", { exact: true }), "Provider proposal")
  }

  await openSetup(reviewerPage, origin)
  const panel = approvalPanel(reviewerPage)
  await waitForOutcome(reviewerPage, panel, "Read provider review")
  assert.deepEqual(await panel.locator("dd").allTextContents(), expectedReview, "Reviewed provider details disagree with original synthetic evidence")
  const approved = panel.getByRole("status").filter({ hasText: "Settlement setup was approved." })
  if (fixture.state !== "approved") {
    assert.equal(await panel.locator('input[name="settlementId"]').getAttribute("value"), evidence.settlementId, "Review form targets a different settlement")
    await panel.locator('input[name="reviewed"]').check()
    await panel.getByRole("button", { name: "Approve setup", exact: true }).click()
  }

  await waitForOutcome(reviewerPage, approved, "Provider approval")
  return { state: "approved", providerId: evidence.providerId, settlementId: evidence.settlementId, requesterId: evidence.requesterId, reviewerId: evidence.reviewerId }
}

module.exports = { approvePreparedLocalProvider }
