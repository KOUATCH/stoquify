/** @jest-environment node */
import { Prisma } from "@prisma/client"
import { reviewSiteShortageInTx } from "../site-shortage-review.service"
import { readSiteSupplyForReviewInTx } from "../site-projected-supply.service"

jest.mock("../site-projected-supply.service", () => ({ readSiteSupplyForReviewInTx: jest.fn() }))
const d = (n: number) => new Prisma.Decimal(n)
const input = { organizationId: "tenant", itemId: "sku", locationId: "branch" }
const scope = { organizationId: "tenant", actorId: "planner", sessionId: "session", sessionToken: "token" }
const item = { reorderLevel: d(5.5), reorderQuantity: d(0), trackSerialNumbers: false }
const level = { id: "level", version: 11, reorderPoint: d(0), reorderPointMode: "INHERIT", reorderPointRevision: 2 }
const summary = { available: 0, reserved: 1, transferInTransit: 2.25, transferUncertain: 0, purchaseDue: 0,
  projectedAvailable: 2.25, held: 1, rejected: 0, accepted: 1, overdue: 0, unassignedPurchase: 0, uncertain: 0 }

function stores(site = level, product: Omit<typeof item, "reorderQuantity"> & { reorderQuantity: Prisma.Decimal | null } = item) {
  return {
    inventoryLevel: { findUnique: jest.fn().mockResolvedValue(site) },
    item: { findFirstOrThrow: jest.fn().mockResolvedValue(product) },
  }
}
function evidence(available = summary.projectedAvailable, asOf = "2026-11-20T10:10:00.000Z", revision = "first") {
  ;(readSiteSupplyForReviewInTx as jest.Mock).mockResolvedValue({
    projection: { ...input, purchaseVisible: true, asOf, summary: { ...summary, projectedAvailable: available } }, evidenceRevision: revision,
  })
}
beforeEach(() => { jest.clearAllMocks(); evidence() })

it("keeps an unconfigured lot quantity absent, computes a fractional gap and ignores the clock and reviewer in the demand revision", async () => {
  const tx = stores(level, { ...item, reorderQuantity: null }) as unknown as Prisma.TransactionClient
  const a = await reviewSiteShortageInTx(tx, input, scope)
  evidence(2.25, "2026-11-20T10:50:00.000Z")
  const b = await reviewSiteShortageInTx(tx, input, { ...scope, actorId: "another planner" })
  expect(a).toMatchObject({ state: "SHORTFALL", shortfall: 3.25, configuredOrderQuantity: null, policy: { source: "ITEM_DEFAULT", threshold: 5.5, revision: 2 } })
  expect(a.revision).toBe(b.revision)
  expect(a.reviewedBy).not.toBe(b.reviewedBy)
  evidence(2.25, b.asOf, "different underlying document")
  expect((await reviewSiteShortageInTx(tx, input, scope)).revision).not.toBe(a.revision)
})

it("preserves an intentional zero, including exact equality, a covered site and a negative balance", async () => {
  const tx = stores({ ...level, reorderPointMode: "OVERRIDE" }) as unknown as Prisma.TransactionClient
  evidence(0)
  expect(await reviewSiteShortageInTx(tx, input, scope)).toMatchObject({ state: "AT_THRESHOLD", shortfall: 0, policy: { source: "SITE_OVERRIDE", threshold: 0 } })
  evidence(1)
  expect(await reviewSiteShortageInTx(tx, input, scope)).toMatchObject({ state: "COVERED", shortfall: 0 })
  evidence(-0.125)
  expect(await reviewSiteShortageInTx(tx, input, scope)).toMatchObject({ state: "SHORTFALL", shortfall: 0.125 })
})

it("reads no additional stock or policy information after the shared scope check denies access", async () => {
  const tx = stores()
  ;(readSiteSupplyForReviewInTx as jest.Mock).mockRejectedValue(new Error("Denied"))
  await expect(reviewSiteShortageInTx(tx as unknown as Prisma.TransactionClient, input, scope)).rejects.toThrow("Denied")
  expect(tx.item.findFirstOrThrow).not.toHaveBeenCalled()
  expect(tx.inventoryLevel.findUnique).not.toHaveBeenCalled()
})
