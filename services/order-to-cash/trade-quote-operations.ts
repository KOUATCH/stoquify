export type OfferFact = {
  issuedAt: Date
  expiresAt: Date
  decision: "ACCEPT" | "DECLINE" | "REQUEST_CHANGE" | null
  respondedAt: Date | null
  verified: boolean
  superseded: number
  withdrawn: boolean
  linkExpired: boolean
  converted: boolean
  confirmedAt: Date | null
  cancelled: boolean
  held: boolean
  broken: boolean
}

const owners = {
  INTEGRITY: "SALES_FINANCE", CREDIT: "FINANCE", OVERDUE: "SALES", CHANGE: "SALES", LINK_EXPIRED: "SALES",
} as const
type Code = keyof typeof owners
type Issue = { code: Code; owner: typeof owners[Code]; index: number | null; since: string }
const week = 7 * 24 * 60 * 60 * 1000

function rate(numerator: number, denominator: number, immature: number, unreliable: boolean) {
  const state = unreliable ? "UNKNOWN" : denominator ? "MEASURED" : immature ? "IMMATURE" : "UNKNOWN"
  return { state, numerator, denominator, immature } as const
}

// One row per logical offer, selected by the server. All instants come from retained
// records or the database clock. Never spread a source object into the report.
export function measureQuotes(
  facts: OfferFact[], asOf: Date, enabledAt: Date | null, mode: "REHEARSAL" | "LIVE",
) {
  const exceptions: Issue[] = []
  let accepted = 0, declined = 0, changes = 0, pending = 0, expired = 0, withdrawn = 0
  let superseded = 0, confirmed = 0, converted = 0, reversed = 0, verified = 0, invalid = 0
  let mature = 0, onTime = 0, activated = false
  const now = asOf.getTime()
  for (const [index, row] of facts.entries()) {
    const { respondedAt, confirmedAt, decision } = row
    const alert = (code: Code, start: Date) =>
      exceptions.push({ code, owner: owners[code], index, since: start.toISOString() })
    superseded += row.superseded
    if (row.broken || row.issuedAt > asOf || !!decision !== !!respondedAt ||
        (respondedAt && (!row.verified || respondedAt < row.issuedAt || respondedAt > asOf || respondedAt >= row.expiresAt)) ||
        (row.converted && decision !== "ACCEPT") ||
        (confirmedAt && (!row.converted || !respondedAt || confirmedAt < respondedAt || confirmedAt > asOf))) {
      invalid++
      alert("INTEGRITY", row.issuedAt)
      continue
    }
    if (row.verified) verified++
    if (row.withdrawn && !decision) { withdrawn++; continue }
    if (!respondedAt) {
      if (row.expiresAt <= asOf) expired++
      else {
        pending++
        if (row.linkExpired) alert("LINK_EXPIRED", row.issuedAt)
      }
      continue
    }
    if (decision === "DECLINE") { declined++; continue }
    if (decision === "REQUEST_CHANGE") {
      changes++
      if (!row.withdrawn) alert("CHANGE", respondedAt)
      continue
    }
    accepted++
    if (row.converted) converted++
    if (row.cancelled) reversed++
    const deadline = respondedAt.getTime() + week
    if (confirmedAt) {
      confirmed++
      if (enabledAt && confirmedAt >= enabledAt && +confirmedAt <= +enabledAt + week) activated = true
    } else if (!row.cancelled) {
      if (row.held) alert("CREDIT", respondedAt)
      else if (deadline <= now || row.withdrawn || row.expiresAt <= asOf) alert("OVERDUE", respondedAt)
    }
    if (deadline <= now) {
      mature++
      if (confirmedAt && +confirmedAt <= deadline) onTime++
    }
  }
  const incomplete = invalid > 0
  const aged = enabledAt !== null && +enabledAt + week <= now
  const rank = Object.keys(owners)
  exceptions.sort((a, b) => rank.indexOf(a.code) - rank.indexOf(b.code) || a.since.localeCompare(b.since))
  return {
    mode, asOf: asOf.toISOString(), issued: facts.length, verified, superseded, converted, confirmed,
    pending, expired, declined, changes, withdrawn, reversed, invalid,
    acceptance: rate(accepted, accepted + declined + changes + expired, pending, incomplete),
    conversion: rate(onTime, mature, accepted - mature, incomplete),
    activation: rate(Number(aged && activated), Number(aged), Number(enabledAt !== null && !aged), incomplete || !enabledAt),
    exceptions,
  }
}

export type QuoteOperations = ReturnType<typeof measureQuotes>
