import { Prisma } from "@prisma/client"
import { recordDeliveryCreditAppliedToReceivableInTx } from "../customer-receivable-delivery-credit.service"
import {
  appendCustomerReceivableLifecycleStateInTx,
  recordCustomerReceivableSettlementAppliedInTx,
  recordCustomerReceivableSettlementReversedInTx,
} from "../customer-receivable-lifecycle.service"
import { receivableCreditedAmount } from "../customer-receivable-credit-balance"
jest.mock("@/services/events/business-event.service", () => ({
  hashBusinessPayload: (input: unknown) =>
    require("node:crypto").createHash("sha256").update(JSON.stringify(input)).digest("hex"),
  recordBusinessEventInTx: jest.fn(async () => ({ event: { id: "lifecycle-event" }, created: true })),
  markBusinessEventAppliedInTx: jest.fn(),
}))
const D = (n: Prisma.Decimal.Value) => new Prisma.Decimal(n)
const credit = {
  organizationId: "org",
  documentId: "invoice",
  creditId: "credit",
  actorId: "checker",
  amount: "30.00",
  businessEventId: "credit-event",
  evidenceHash: "c".repeat(64),
  effectiveAt: new Date("2026-09-08T12:34:00Z"),
}
type Row = {
  id: string
  version: number
  status: string
  paidAmount: Prisma.Decimal
  unpaidAmount: Prisma.Decimal
  metadata?: Prisma.JsonValue
  stateHash: string
  [key: string]: unknown
}
function harness() {
  const rows: Row[] = [
    {
      id: "v1",
      version: 1,
      status: "ISSUED",
      paidAmount: D(0),
      unpaidAmount: D(100),
      stateHash: "a".repeat(64),
      organizationId: "org",
      documentId: "invoice",
    },
  ]
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...args: unknown[]) => {
      const sql = strings.join("?")
      if (sql.includes("FROM delivery_receivable_credit_evidence_v1") && args.includes("credit")) {
        if (sql.includes("SELECT d.id"))
          return args.some((x) => Prisma.Decimal.isDecimal(x) && x.eq(30)) ? [{ creditId: "credit" }] : []
        return [{ amount: D(30) }]
      }
      return []
    }),
    customerReceivableDocument: {
      findFirst: jest.fn(async () => ({
        id: "invoice",
        documentNumber: "INV-1",
        totalAmount: D(100),
        documentHash: "b".repeat(64),
      })),
    },
    customerReceivableDocumentState: {
      findFirst: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          [...rows].reverse().find((row) => Object.entries(where).every(([k, v]) => row[k] === v)) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { ...data, id: "v" + data.version }
        rows.push(row)
        return row
      }),
    },
    auditLog: { create: jest.fn() },
  }
  return { tx: tx as unknown as Prisma.TransactionClient, rows }
}
describe("delivery credits use a separate noncash invoice balance", () => {
  it("retains legacy zero and rejects malformed stored credit evidence", () => {
    expect(receivableCreditedAmount(null).isZero()).toBe(true)
    expect(receivableCreditedAmount({ gate: "legacy" }).isZero()).toBe(true)
    expect(receivableCreditedAmount({ deliveryCreditV1: { creditedAmount: "20.00" } }).toFixed(2)).toBe(
      "20.00",
    )
    for (const value of [null, 2, "-1.00", "1.001", "2", "2e5"]) {
      expect(() => receivableCreditedAmount({ deliveryCreditV1: { creditedAmount: value } })).toThrow(
        /requires review/i,
      )
    }
  })
  it("keeps a partial credit separate through two cash applications, a reversal and exact retries", async () => {
    const { tx, rows } = harness()
    const first = await recordDeliveryCreditAppliedToReceivableInTx(tx, credit)
    expect(first.state.status).toBe("ISSUED")
    const cash = {
      organizationId: "org",
      documentId: "invoice",
      actorId: "collector",
      effectiveAt: credit.effectiveAt,
      evidenceHash: "d".repeat(64),
      settlementAllocationId: "cash-1",
      amount: "50.00",
    }
    const paid = await recordCustomerReceivableSettlementAppliedInTx(tx, cash)
    expect(
      [paid.state.paidAmount, receivableCreditedAmount(paid.state.metadata), paid.state.unpaidAmount].map(
        (x) => x.toFixed(2),
      ),
    ).toEqual(["50.00", "30.00", "20.00"])
    const last = await recordCustomerReceivableSettlementAppliedInTx(tx, {
      ...cash,
      settlementAllocationId: "cash-2",
      amount: "20.00",
    })
    expect(last.state.status).toBe("PAID")
    const reversed = await recordCustomerReceivableSettlementReversedInTx(tx, {
      ...cash,
      actorId: "independent reviewer",
    })
    expect(
      [
        reversed.state.paidAmount,
        receivableCreditedAmount(reversed.state.metadata),
        reversed.state.unpaidAmount,
      ].map((x) => x.toFixed(2)),
    ).toEqual(["20.00", "30.00", "50.00"])
    expect((await recordDeliveryCreditAppliedToReceivableInTx(tx, credit)).state.id).toBe(first.state.id)
    expect((await recordCustomerReceivableSettlementAppliedInTx(tx, cash)).state.id).toBe(paid.state.id)
    expect(
      (await recordCustomerReceivableSettlementReversedInTx(tx, { ...cash, actorId: "independent reviewer" }))
        .state.id,
    ).toBe(reversed.state.id)
    expect(rows).toHaveLength(5)
  })
  it("denies an excess invoice credit and prevents arbitrary metadata and same-state changes", async () => {
    const { tx, rows } = harness()
    rows[0].paidAmount = D(90)
    rows[0].unpaidAmount = D(10)
    rows[0].status = "PARTIALLY_PAID"
    await expect(recordDeliveryCreditAppliedToReceivableInTx(tx, credit)).rejects.toThrow(
      /amount still open/i,
    )
    const other = {
      organizationId: "org",
      documentId: "invoice",
      actorId: "operator",
      status: "ISSUED" as const,
      paidAmount: 0,
      unpaidAmount: 100,
      effectiveAt: credit.effectiveAt,
      sourceType: "OTHER",
      sourceId: "other",
    }
    await expect(
      appendCustomerReceivableLifecycleStateInTx(tx, {
        ...other,
        metadata: { deliveryCreditV1: { creditedAmount: "5.00" } },
      }),
    ).rejects.toThrow(/verified posted source/i)
    rows[0].status = "ISSUED"
    rows[0].paidAmount = D(0)
    rows[0].unpaidAmount = D(100)
    await expect(appendCustomerReceivableLifecycleStateInTx(tx, other)).rejects.toThrow(/cannot transition/i)
    expect(rows).toHaveLength(1)
  })
})
