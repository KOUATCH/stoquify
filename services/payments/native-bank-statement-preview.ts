import "server-only"
import { createHash } from "node:crypto"
import { Prisma } from "@prisma/client"
import { z } from "zod"
import { StandardStatementAdapter } from "./adapters/mobile-money-hmac.adapter"
import { STATEMENT_ENVELOPE_VERSION, STATEMENT_MAX_BYTES, statementDate, statementDocument } from "./adapters/statement-pilot-format"
import { PaymentIngestionError } from "./payment-ingestion.types"

const profile = "STOQUIFY_SYNTHETIC_BANK_V1"
const account = "STOQUIFY-SYNTHETIC-ACCOUNT"
const currency = "XAF"
const header = "profile,account,currency,periodStart,periodEnd,openingBalance,closingBalance,bookedDate,transactionId,entry,signedAmount,returnOf"
const version = "1"
const amountText = z.string().regex(/^-?(?:0|[1-9]\d{0,11})(?:\.\d{1,2})?$/)
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const reference = z.string().regex(/^FIX-[A-Z0-9-]{1,60}$/)
const nativeRow = z.object({
  profile: z.literal(profile), account: z.literal(account), currency: z.literal(currency),
  periodStart: isoDay, periodEnd: isoDay, openingBalance: amountText, closingBalance: amountText,
  bookedDate: isoDay, transactionId: reference,
  entry: z.enum(["CREDIT", "DEBIT", "FEE", "RETURN"]), signedAmount: amountText,
  returnOf: z.union([reference, z.literal("")]),
}).strict()

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
function invalid(message: string, sourceRow?: number): never {
  throw new PaymentIngestionError("INVALID_PAYLOAD", message, sourceRow === undefined ? {} : { sourceRow })
}

/** Read-only normalization for the one explicit synthetic bank fixture profile. */
export function previewSyntheticNativeBankStatement(bytes: Uint8Array) {
  if (bytes.byteLength > STATEMENT_MAX_BYTES) throw new PaymentIngestionError("PAYLOAD_TOO_LARGE", "Statement exceeds 5 MiB.")
  let raw: string
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new PaymentIngestionError("INVALID_PAYLOAD", "Statement file is not valid UTF-8.")
  }
  const physicalRows = raw.replace(/^\uFEFF/, "").split(/\r?\n/)
  if (physicalRows.at(-1) === "") physicalRows.pop()
  if (physicalRows[0] !== header) invalid("The statement does not match the qualified synthetic CSV profile.")
  const { rows } = statementDocument(raw)
  if (rows.length !== physicalRows.length - 1 || physicalRows.slice(1).some(row => row.includes('"')))
    invalid("The synthetic profile requires exactly one physical line per transaction.")

  const lines = rows.map((rawRow, index) => {
    const sourceRow = index + 2
    const parsed = nativeRow.safeParse(rawRow)
    if (!parsed.success) invalid("The row does not match the qualified synthetic account and format.", sourceRow)
    const row = parsed.data
    const amount = new Prisma.Decimal(row.signedAmount)
    const credit = row.entry === "CREDIT" || row.entry === "RETURN"
    if (amount.isZero() || (credit ? amount.lt(0) : amount.gt(0)) || (row.entry === "RETURN") !== Boolean(row.returnOf))
      invalid("The row has incompatible amount sign or return evidence.", sourceRow)
    if (!statementDate(row.bookedDate)) invalid("The booked date is invalid.", sourceRow)
    return { row, sourceRow, amount, sourceRowSha256: sha256(physicalRows[index + 1]) }
  })
  const first = lines[0].row
  const start = statementDate(first.periodStart)!
  const end = statementDate(first.periodEnd)!
  if (start > end) invalid("The declared coverage is reversed.", 2)

  const byId = new Map<string, typeof lines[number]>()
  const totals = { credit: new Prisma.Decimal(0), debit: new Prisma.Decimal(0), fee: new Prisma.Decimal(0) }
  const returned = new Map<string, Prisma.Decimal>()
  for (const line of lines) {
    const { row, sourceRow, amount } = line
    if (row.periodStart !== first.periodStart || row.periodEnd !== first.periodEnd
      || row.openingBalance !== first.openingBalance || row.closingBalance !== first.closingBalance
      || row.bookedDate < first.periodStart || row.bookedDate > first.periodEnd)
      invalid("The row is outside the declared statement coverage or disagrees with its balances.", sourceRow)
    if (byId.has(row.transactionId)) invalid("The statement repeats a transaction identity.", sourceRow)
    if (row.entry === "RETURN") {
      const original = byId.get(row.returnOf)
      const totalReturn = (returned.get(row.returnOf) ?? new Prisma.Decimal(0)).plus(amount)
      if (!original || original.row.entry !== "DEBIT" || original.row.bookedDate > row.bookedDate || totalReturn.gt(original.amount.abs()))
        invalid("A return requires a preceding debit in this fixture with sufficient unreversed amount.", sourceRow)
      returned.set(row.returnOf, totalReturn)
    }
    byId.set(row.transactionId, line)
    if (row.entry === "DEBIT") totals.debit = totals.debit.plus(amount.abs())
    else if (row.entry === "FEE") totals.fee = totals.fee.plus(amount.abs())
    else totals.credit = totals.credit.plus(amount)
  }
  const opening = new Prisma.Decimal(first.openingBalance)
  const closing = new Prisma.Decimal(first.closingBalance)
  const net = totals.credit.minus(totals.debit).minus(totals.fee)
  if (!opening.plus(net).eq(closing)) invalid("Opening balance plus signed movement does not equal closing balance.")

  const canonical = JSON.stringify({
    formatVersion: STATEMENT_ENVELOPE_VERSION, providerCode: profile, providerAccountId: account, currencyCode: currency,
    periodStart: start.toISOString(), periodEnd: end.toISOString(),
    lines: lines.map(({ row, amount }, index) => ({
      lineNumber: index + 1,
      providerTransactionId: row.transactionId,
      direction: row.entry === "RETURN" ? "CREDIT" : row.entry,
      currency,
      date: row.bookedDate,
      amount: amount.abs().toFixed(2),
      ...(row.returnOf ? { originalProviderTransactionId: row.returnOf } : {}),
    })),
  })
  const adapter = new StandardStatementAdapter(profile, "BANK_STATEMENT")
  const normalized = adapter.parseStatement({ rawContent: canonical })
  return {
    profile, version, account, currency, sourceSha256: sha256(bytes), normalizedSha256: sha256(canonical),
    coverage: { kind: "SYNTHETIC_DECLARED" as const, start: first.periodStart, end: first.periodEnd },
    totals: {
      count: normalized.lines.length, opening: opening.toFixed(2), closing: closing.toFixed(2),
      credit: totals.credit.toFixed(2), debit: totals.debit.toFixed(2), fee: totals.fee.toFixed(2), net: net.toFixed(2),
    },
    rows: normalized.lines.map((line, index) => ({
      sourceRow: lines[index].sourceRow,
      sourceRowSha256: lines[index].sourceRowSha256,
      transactionId: line.providerTransactionId,
      date: lines[index].row.bookedDate,
      direction: line.direction,
      amount: new Prisma.Decimal(line.amount).toFixed(2),
      signedAmount: lines[index].amount.toFixed(2),
      returnOf: lines[index].row.returnOf || null,
    })),
  }
}
