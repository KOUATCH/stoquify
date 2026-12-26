import { Prisma } from "@prisma/client"
import {
  assertGroupedTransferDonorInTx,
  assertReplenishmentDonorCapacityInTx,
  denyLegacyGroupedReplenishmentPostingInTx,
} from "../branch-replenishment-donor"

jest.mock("server-only", () => ({}))

const decimal = (number: string) => new Prisma.Decimal(number)
const scope = { organizationId: "org", donorLocationId: "donor" }
const transfer = {
  id: "transfer", organizationId: "org", transferNumber: "TR-000001", createdById: "maker",
  fromLocationId: "donor", toLocationId: "destination", expectedDate: new Date("2026-12-01T00:00:00Z"),
  lines: [{ id: "native-line", itemId: "item-a", requestedQuantity: decimal("3") }],
}
const owner = {
  id: "owner", documentNumber: transfer.transferNumber, actorId: "maker", locationId: "destination", requestHash: "reviewed-hash", lineCount: 1,
  reviewedInput: { fromLocationId: "donor", locationId: "destination", expectedDate: "2026-12-01", lines: [{ itemId: "item-a", quantity: "3" }] },
}
const decision = {
  itemId: "item-a", locationId: "destination", actorId: "maker", stockTransferId: "transfer", nativeLineId: "native-line", quantity: "3",
  requestHash: "reviewed-hash", terms: { nativeLineId: "native-line", fromLocationId: "donor", expectedDate: "2026-12-01" },
}

function client(...responses: unknown[][]) {
  const read = jest.fn()
  for (const response of responses) read.mockResolvedValueOnce(response)
  return { tx: { $queryRaw: read } as unknown as Prisma.TransactionClient, read }
}

test("locks donor keys in sorted order and admits exact headroom after open claims", async () => {
  const { tx, read } = client([], [],
    [{ id: "item-a", reorderLevel: "4" }, { id: "item-b", reorderLevel: "9" }],
    [{ itemId: "item-a", available: "8", reorderPoint: "0", mode: "INHERIT" },
      { itemId: "item-b", available: "2.750", reorderPoint: "1.125", mode: null }],
    [{ itemId: "item-a", quantity: "1", allPositive: true }, { itemId: "item-b", quantity: "0.500", allPositive: true }],
  )
  await expect(assertReplenishmentDonorCapacityInTx(tx, { ...scope, lines: [
    { itemId: "item-b", quantity: decimal("1.125") }, { itemId: "item-a", quantity: decimal("3") },
  ] })).resolves.toBeUndefined()
  expect(read.mock.calls[0][0].values).toEqual([JSON.stringify(["site-shortage-draft", "org", "item-a", "donor"])])
  expect(read.mock.calls[1][0].values).toEqual([JSON.stringify(["site-shortage-draft", "org", "item-b", "donor"])])
  expect(read.mock.calls[3][0].sql).toContain("FOR UPDATE OF v")
})

test("rejects unconfirmed legacy zero and a donor below its floor", async () => {
  const levels = (mode: string | null, reorderPoint: string) => [{ itemId: "item-a", available: "5", reorderPoint, mode }]
  const first = client([], [{ id: "item-a", reorderLevel: "0" }], levels(null, "0"), [])
  const second = client([], [{ id: "item-a", reorderLevel: "0" }], levels("OVERRIDE", "2"), [{ itemId: "item-a", quantity: "1", allPositive: true }])
  const input = { ...scope, lines: [{ itemId: "item-a", quantity: decimal("3") }] }
  await expect(assertReplenishmentDonorCapacityInTx(first.tx, input)).rejects.toThrow("Confirm the replenishment donor reorder point")
  await expect(assertReplenishmentDonorCapacityInTx(second.tx, input)).rejects.toThrow("below the reorder point")
})

test("falls back for pre-migration and unlinked transfers and rejects grouped legacy posting", async () => {
  const preMigration = client([{ ready: false }])
  await expect(assertGroupedTransferDonorInTx(preMigration.tx, transfer)).resolves.toBeUndefined()
  expect(preMigration.read).toHaveBeenCalledTimes(1)
  await expect(denyLegacyGroupedReplenishmentPostingInTx(client([{ ready: true }], []).tx, "org", "transfer")).resolves.toBeUndefined()
  await expect(denyLegacyGroupedReplenishmentPostingInTx(client([{ ready: true }], [owner]).tx, "org", "transfer")).rejects.toThrow("reviewed transfer workflow")
})

test("checks original grouped request and native line identities before taking donor capacity", async () => {
  const wrongDestination = client([{ ready: true }], [owner])
  await expect(assertGroupedTransferDonorInTx(wrongDestination.tx, { ...transfer, toLocationId: "changed" })).rejects.toThrow("reviewed draft")
  expect(wrongDestination.read).toHaveBeenCalledTimes(2)
  const changedLine = { ...transfer.lines[0], requestedQuantity: decimal("2") }
  const wrongQuantity = client([{ ready: true }], [owner], [decision], [changedLine])
  await expect(assertGroupedTransferDonorInTx(wrongQuantity.tx, { ...transfer, lines: [changedLine] })).rejects.toThrow("reviewed draft")
  expect(wrongQuantity.read).toHaveBeenCalledTimes(4)
})

test("revalidates a reviewed grouped transfer and excludes that exact transfer from open claims", async () => {
  const { tx, read } = client([{ ready: true }], [owner], [decision], transfer.lines, [],
    [{ id: "item-a", reorderLevel: "4" }], [{ itemId: "item-a", available: "8", reorderPoint: "0", mode: "INHERIT" }],
    [{ itemId: "item-a", quantity: "1", allPositive: true }])
  await expect(assertGroupedTransferDonorInTx(tx, transfer)).resolves.toBeUndefined()
  const claim = read.mock.calls[7][0]
  expect(claim.sql).toContain("t.id IS DISTINCT FROM")
  expect(claim.values).toEqual(["org", "donor", "transfer", "item-a"])
})
