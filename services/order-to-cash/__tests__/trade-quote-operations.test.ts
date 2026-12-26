import { measureQuotes, type OfferFact } from "../trade-quote-operations"

const day = 86400000
const now = Date.UTC(2026, 11, 20, 12)
const ago = (n: number) => new Date(now - n * day)
const offer = (patch: Partial<OfferFact> = {}): OfferFact => ({
  issuedAt: ago(10), expiresAt: ago(6), decision: "ACCEPT", respondedAt: ago(9),
  verified: true, superseded: 0, withdrawn: false, linkExpired: false,
  converted: true, confirmedAt: ago(2), cancelled: false, held: false, broken: false, ...patch,
})
const run = (facts: OfferFact[], enabledAt: Date | null = ago(10)) =>
  measureQuotes(facts, new Date(now), enabledAt, "REHEARSAL")
const unanswered = { decision: null, respondedAt: null, confirmedAt: null, converted: false } as const

it("counts issued offers once and only matures accepted orders after seven complete days", () => {
  const result = run([
    offer({ superseded: 2 }), offer({ confirmedAt: ago(1) }),
    offer({ ...unanswered, decision: "DECLINE", respondedAt: ago(7) }),
    offer(unanswered), offer({ ...unanswered, expiresAt: ago(-1), linkExpired: true }),
    offer({ respondedAt: ago(1), expiresAt: ago(-2), confirmedAt: ago(0) }),
  ])
  expect(result).toMatchObject({ issued: 6, superseded: 2, pending: 1, expired: 1, declined: 1,
    acceptance: { numerator: 3, denominator: 5 }, conversion: { numerator: 1, denominator: 2, immature: 1 },
    activation: { numerator: 0, denominator: 1 }, confirmed: 3 })
  expect(result.exceptions.map(e => e.code)).toContain("LINK_EXPIRED")
})

it("distinguishes no population, an open cohort and a fully measured zero", () => {
  expect(run([], null)).toMatchObject({ acceptance: { state: "UNKNOWN" }, activation: { state: "UNKNOWN" } })
  expect(run([offer({ confirmedAt: ago(4) })]).activation).toMatchObject({ numerator: 1, denominator: 1 })
  expect(run([], ago(7)).activation).toEqual({ state: "MEASURED", numerator: 0, denominator: 1, immature: 0 })
  expect(run([], ago(6)).activation.state).toBe("IMMATURE")
  expect(run([offer({ respondedAt: ago(6), confirmedAt: null })]).conversion.state).toBe("UNKNOWN")
  expect(run([offer({ respondedAt: ago(6), expiresAt: ago(5), confirmedAt: null })]).conversion.state).toBe("IMMATURE")
  expect(run([offer({ confirmedAt: null })]).conversion).toMatchObject({ numerator: 0, denominator: 1 })
})

it("keeps a later cancellation visible without erasing a confirmed conversion", () => {
  expect(run([offer({ cancelled: true })])).toMatchObject({ reversed: 1, conversion: { numerator: 1, denominator: 1 } })
})

it("routes missing or inconsistent evidence for joint review and suppresses a misleading rate", () => {
  for (const invalid of [offer({ broken: true }), offer({ verified: false }), offer({ respondedAt: null }),
    offer({ confirmedAt: ago(10) }), offer({ respondedAt: ago(5) }), offer({ converted: false })]) {
    const report = run([invalid])
    expect(report.exceptions[0]).toMatchObject({ code: "INTEGRITY", owner: "SALES_FINANCE" })
    expect(report.conversion.state).toBe("UNKNOWN")
    expect(report.activation.state).toBe("UNKNOWN")
  }
})

it("returns only minimized indices for drill-down, ordered by severity and age", () => {
  const secret = "synthetic-person@example.invalid?token=do-not-return"
  const result = run([{ ...offer({ confirmedAt: null, held: true }), extra: secret } as OfferFact,
    offer({ ...unanswered, withdrawn: true }), offer({ broken: true })])
  expect(result.exceptions.map(e => e.index)).toEqual([2, 0])
  expect(result.exceptions[1].owner).toBe("FINANCE")
  expect(JSON.stringify(result)).not.toContain(secret)
})
