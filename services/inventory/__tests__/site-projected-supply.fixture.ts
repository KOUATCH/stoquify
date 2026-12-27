import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { confirmPurchaseReceiving, previewPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { approvedOrder, fixture } from "./purchase-commercial-basis.fixture"

export async function projectionViewer(organizationId: string, code: string, purchase: boolean) {
  const permissions = ["dashboard.read", "inventory.items.read", "inventory.levels.read", "locations.read", ...(purchase ? ["purchases.orders.read"] : [])]
  const who = await db.user.create({
    data: { organizationId, email: randomUUID() + "@example.invalid", firstName: code, lastName: "Projection fixture",
      isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [],
      roles: { create: { organizationId, code, nameEn: code, permissions } } },
  })
  const session = await db.session.create({ data: { userId: who.id, token: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) } })
  return { organizationId, actorId: who.id, sessionId: session.id, sessionToken: session.token }
}

/** Isolated organization with a real approved ten-unit PO and a mixed delivery of two accepted, three held and one rejected. */
export async function siteProjectedSupplyFixture() {
  const f = await fixture()
  const planner = await projectionViewer(f.organizationId, "administrator", true)
  const stockOnly = await projectionViewer(f.organizationId, "stock_observer", false)
  const siteReader = await projectionViewer(f.organizationId, "site_buyer", true)
  await db.location.update({ where: { id: f.locationId }, data: { managerId: stockOnly.actorId } })
  const alternate = await db.location.create({ data: { organizationId: f.organizationId, code: randomUUID(), name: "Alternate receiving site", managerId: siteReader.actorId } })
  const order = await approvedOrder(f, 0, 0)
  const lineId = order.lines[0].id
  const draft = { kind: "receiveMixed" as const, orderId: order.id, supplierDeliveryReference: "M04a-mixed-" + randomUUID(), allocations: [
    { disposition: "ACCEPT" as const, lineId, receivedQuantity: 2 },
    { disposition: "HOLD" as const, lineId, receivedQuantity: 3, reason: "Inspection pending" },
    { disposition: "REJECT" as const, lineId, receivedQuantity: 1, reason: "Packaging damaged" },
  ] }
  const preview = await previewPurchaseReceiving(draft, f.reviewer)
  await confirmPurchaseReceiving({ draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() }, f.reviewer)
  return { ...f, planner, stockOnly, siteReader, order, alternateId: alternate.id,
    query: { organizationId: f.organizationId, itemId: f.itemId, locationId: f.locationId } }
}
