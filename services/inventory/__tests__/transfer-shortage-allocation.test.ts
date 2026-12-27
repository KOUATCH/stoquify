import { Prisma } from "@prisma/client"
import { remainingTransferShare } from "../transfer-tracking-posting"
const d = (v: string|number) => new Prisma.Decimal(v)
const base = { dispatchedQuantity:d(3), dispatchedValue:d("299.99"), receivedQuantity:d(1), receivedValue:d(100), disposedQuantity:d(0), disposedValue:d(0) }
it("uses the same cumulative original share for receipts and write-offs including the final rounding residual", () => {
  const loss = remainingTransferShare(base,d(1))
  expect(loss.toFixed(2)).toBe("99.99")
  const last = remainingTransferShare({...base,disposedQuantity:d(1),disposedValue:loss},d(1))
  expect(last.toFixed(2)).toBe("100.00")
  expect(base.receivedValue.plus(loss).plus(last).eq(base.dispatchedValue)).toBe(true)
})
it("denies already settled units and inconsistent retained carrying cost", () => {
  expect(() => remainingTransferShare({...base,disposedQuantity:d(1),disposedValue:d("99.99")},d(2))).toThrow(/outstanding/)
  expect(() => remainingTransferShare({...base,receivedValue:d("99.99")},d(1))).toThrow(/Reconcile/)
})
it("allows a zero-valued disposition with positive outstanding quantity", () => {
  expect(remainingTransferShare({...base,dispatchedValue:d(0),receivedValue:d(0)},d(1)).toFixed(2)).toBe("0.00")
})
