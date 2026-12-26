import { createHash, randomUUID } from "node:crypto"
import { importProviderStatement } from "@/services/payments/statement-import.service"
import { db } from "@/prisma/db"
import { approveFixturePayment, supplierPaymentEligibilityFixture } from "./payment-method-eligibility.fixture"
import { confirmPaymentRelease, previewPaymentRelease } from "../payment-release.service"

const dayMs = 86_400_000
const asDay = (at: Date) => at.toISOString().slice(0, 10)
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
export function fridayAtMonthEnd(direction: 1 | -1 = 1) {
  const candidate = new Date()
  candidate.setUTCHours(11, 0, 0, 0)
  do { candidate.setUTCDate(candidate.getUTCDate() + direction) }
  while (candidate.getUTCDay() !== 5 || new Date(+candidate + 4 * dayMs).getUTCMonth() === candidate.getUTCMonth()
    || candidate.getUTCMonth() === 11 || (direction === -1 && +candidate + 4 * dayMs >= Date.now()))
  return candidate
}

export async function supplierBankCalendarFixture(friday: Date) {
  const tuesday = new Date(+friday + 4 * dayMs)
  const fridayDay = asDay(friday), tuesdayDay = asDay(tuesday)
  jest.useFakeTimers({now:friday, doNotFake:["nextTick","setImmediate","clearImmediate","setTimeout","clearTimeout","setInterval","clearInterval","performance","hrtime","queueMicrotask"]})
  try {
    const f = await supplierPaymentEligibilityFixture()
    const paymentId = await approveFixturePayment(f, "BANK_TRANSFER")
    const draft = {paymentRequestId:paymentId, executionReference:"BANK-" + randomUUID(), executedAt:friday.toISOString(),
      evidenceUri:"https://example.invalid/executed", evidenceSha256:hash(paymentId)}
    const checked = await previewPaymentRelease(draft, f.recorder)
    await confirmPaymentRelease({draft, expectedRevision:checked.revision, idempotencyKey:randomUUID()}, f.recorder)
    const payment = await db.supplierPayment.findUniqueOrThrow({where:{id:paymentId}})
    const journal = await db.journalEntry.findFirstOrThrow({where:{organizationId:f.organizationId, sourceId:paymentId, sourceType:"SUPPLIER_PAYMENT"}})
    jest.setSystemTime(tuesday)
    const statement = JSON.stringify({formatVersion:"stoquify-statement-v1",providerCode:"TR_BANK",providerAccountId:f.providerAccountId,currencyCode:"XAF",
      periodStart:asDay(tuesday)+"T00:00:00.000Z",periodEnd:asDay(tuesday)+"T23:59:59.999Z",
      lines:[{direction:"DEBIT",providerTransactionId:"DEBIT-"+randomUUID(),providerReference:draft.executionReference,
        amount:payment.amount.toFixed(2),currencyCode:payment.currency,occurredAt:tuesday.toISOString()}]})
    const imported = await importProviderStatement({organizationId:f.organizationId,providerAccountId:f.providerAccountId,
      rawContent:statement,fileName:"bank-tuesday.json",importedById:f.reconciler.actorId})
    expect(imported).toMatchObject({status:"IMPORTED",importedLineCount:1})
    const debit = await db.statementLine.findFirstOrThrow({where:{organizationId:f.organizationId,statementFileId:imported.statementFileId},
      include:{statementFile:true}})
    expect(debit.statementFile).toMatchObject({sourceType:"BANK_STATEMENT",fileHash:hash(statement)})
    const calendarId = randomUUID()
    await db.$executeRaw`INSERT INTO supplier_bank_debit_calendars
      (id,"organizationId","providerAccountId",currency,"policyReference","timeZone","effectiveFrom","effectiveThrough","calendarThrough",
       "bankDays","cutoffMinute","maximumBusinessDays","preparedById","approvedById","approvedAt")
      VALUES (${calendarId},${f.organizationId},${f.providerAccountId},'XAF','TEST-ONLY-HOLIDAY','Africa/Douala',
        ${fridayDay}::date,${fridayDay}::date,${tuesdayDay}::date, ARRAY[${fridayDay}::date,${tuesdayDay}::date],
        960,1,${f.requester.actorId},${f.approver.actorId},CURRENT_TIMESTAMP)`
    await db.session.updateMany({where:{id:{in:[f.reconciler.sessionId,f.denied.sessionId]}},
      data:{expiresAt:new Date(+tuesday + dayMs),assuranceVerifiedAt:tuesday}})
    await db.role.updateMany({where:{organizationId:f.organizationId,users:{some:{id:f.denied.actorId}}},
      data:{permissions:{push:["accounting.journal.read","payments.reconciliation.read","payments.reconciliation.exception.resolve","payments.reconciliation.sign"]}}})
    return {f, fridayDay, tuesdayDay, paymentId, journal, debit, calendarId}
  } catch (error) {
    jest.useRealTimers()
    throw error
  }
}
