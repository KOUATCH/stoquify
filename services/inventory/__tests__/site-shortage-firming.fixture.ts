import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { siteProjectedSupplyFixture } from "./site-projected-supply.fixture"

/** Real synthetic mixed receipt at the destination, and an explicitly seeded opening balance at the source. */
export async function siteShortageFirmingFixture() {
  const f = await siteProjectedSupplyFixture()
  const role = await db.role.findFirstOrThrow({ where: { organizationId: f.organizationId, code: "administrator" } })
  await db.role.update({ where: { id: role.id }, data: { permissions: [...role.permissions,
    "inventory.replenishment.manage", "inventory.stock.transfer", "purchases.orders.create", "purchases.orders.update", "purchases.orders.cancel",
  ] } })
  const assurance = { assuranceOrganizationId: f.organizationId, assuranceMethod: "password", assuranceLevel: 1, assuranceVerifiedAt: new Date() }
  await db.session.update({ where: { id: f.planner.sessionId }, data: assurance })
  const user = await db.user.create({ data: {
    organizationId: f.organizationId, email: randomUUID() + "@example.invalid", firstName: "Second planner", lastName: "Firming fixture",
    isActive: true, isVerified: true, emailVerified: true, mfaBackupCodes: [], roles: { connect: { id: role.id } },
  } })
  const session = await db.session.create({ data: { ...assurance, userId: user.id, token: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000) } })
  const secondPlanner = { organizationId: f.organizationId, actorId: user.id, sessionId: session.id, sessionToken: session.token }
  await db.item.update({ where: { id: f.itemId }, data: { reorderLevel: 10, reorderQuantity: 12 } })
  await db.inventoryLevel.create({ data: { itemId: f.itemId, locationId: f.alternateId,
    quantityOnHand: 20, quantityAvailable: 20, averageCost: 100, totalValue: 2000 } })
  return { ...f, secondPlanner }
}
