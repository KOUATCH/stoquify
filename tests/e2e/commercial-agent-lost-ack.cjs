// Isolated S10 drill. Return no acknowledgement to the cashier after the
// authenticated write has completed. Do not retry until the original is found.
const assert = require("node:assert/strict")
const { expect } = require("@playwright/test")
const { inTestSnapshot } = require("../../scripts/commercial-agent-site-readback.cjs")
const { target } = require("./commercial-agent-fixture.cjs")

async function findOriginal() {
  return inTestSnapshot(process.env.COMMERCIAL_AGENT_TEST_DATABASE, async client => {
    const { rows } = await client.query(`
      SELECT s.id,s.reference,s.status,s."stockEventId",s."countedCash"::text cash,
        (SELECT count(*)::int FROM commercial_agent_settlement_lines l WHERE l."organizationId"=o.id AND l."settlementId"=s.id) lines,
        (SELECT count(*)::int FROM inventory_transactions i WHERE i."organizationId"=o.id AND i."referenceId"=s.id) movements,
        (SELECT count(*)::int FROM commercial_agent_sale_postings p WHERE p."organizationId"=o.id AND p."settlementId"=s.id) sales
      FROM organizations o JOIN commercial_agent_settlements s ON s."organizationId"=o.id
      WHERE o.slug='commercial-agent-browser-fixture'`)
    return rows
  })
}

async function testLostAck(page, settlement, probe) {
  const url = new URL(target())
  assert(url.host === "127.0.0.1:55485" && /^\/stoquify_commercial_agent_test_f00[89][0-9a-f]{4}$/.test(url.pathname))
  const address = "http://127.0.0.1:38487/en/dashboard/commercial-agents"
  assert.equal(page.url(), address)
  assert(await probe.settle(page))
  assert.deepEqual(await findOriginal(), [])
  let attempts = 0, delivered = false
  const loseFirstResponse = async route => {
    const request = route.request()
    if (request.method() !== "POST" || !request.headers()["next-action"] || ++attempts !== 1) return route.continue()
    const result = await route.fetch({ maxRetries: 0, maxRedirects: 0, timeout: 60000 })
    delivered = result.status() === 200
    await result.dispose()
    await route.abort("failed")
  }
  await page.route(address, loseFirstResponse)
  try {
    await settlement.getByRole("button", { name: "Record settlement" }).click()
    const retry = settlement.getByRole("button", { name: "Retry same submission" })
    await expect(retry).toBeVisible({ timeout: 65000 })
    assert(delivered && attempts === 1)
    const original = await findOriginal()
    assert.equal(original.length, 1)
    const [{ id, ...row }] = original
    assert(id)
    assert.deepEqual(row, { reference: "PILOT-SETTLEMENT", status: "SUBMITTED", cash: "36500.00",
      stockEventId: null, lines: 1, movements: 0, sales: 0 })
    await retry.click()
    await expect(settlement.getByRole("status").filter({ hasText: "Settlement recorded" })).toBeVisible({ timeout: 60000 })
    assert(await probe.settle(page))
    assert(attempts >= 2)
    assert.deepEqual(await findOriginal(), original)
  } finally {
    await page.unroute(address, loseFirstResponse)
  }
}

module.exports = { testLostAck }
