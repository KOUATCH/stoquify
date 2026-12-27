import { randomUUID } from "node:crypto";
import { db } from "@/prisma/db";
import type { RbacContext } from "@/lib/security/rbac";
import {
  expandPermissions,
  hasRbacPermission,
} from "@/lib/security/rbac-permissions";

/** Write only after the calling test verifies the named disposable database. */
export async function siteShortageFixture() {
  const code = randomUUID();
  const organization = await db.organization.create({
    data: {
      slug: "site-shortage-" + code,
      name: "Site shortage fixture",
      country: "CM",
      currency: "XAF",
      requestedModules: [],
    },
  });
  const organizationId = organization.id;
  const readGrants = [
    "dashboard.read",
    "locations.read",
    "inventory.items.read",
    "inventory.levels.read",
  ];
  async function actor(roleCode: string, manage: boolean, name: string) {
    const role = await db.role.create({
      data: {
        organizationId,
        code: roleCode,
        nameEn: name,
        permissions: manage
          ? [...readGrants, "inventory.replenishment.manage"]
          : readGrants,
      },
    });
    return db.user.create({
      data: {
        organizationId,
        email: randomUUID() + "@example.invalid",
        firstName: name,
        lastName: "Fixture",
        isActive: true,
        isVerified: true,
        emailVerified: true,
        mfaBackupCodes: [],
        roles: { connect: { id: role.id } },
      },
      select: { id: true },
    });
  }
  const admin = await actor("admin", true, "Inventory administrator");
  const manager = await actor("site_planner", true, "Site B planner");
  const reader = await actor("site_reader", false, "Site C reader");
  const sku = "SHORT-" + code.slice(0, 8);
  const item = await db.item.create({
    data: {
      organizationId,
      sku,
      slug: code,
      nameEn: "Planner stock " + sku,
      nameFr: "Stock planifié " + sku,
      imageUrls: [],
      trackInventory: true,
      sellingPrice: 150,
      costPrice: 100,
      reorderLevel: 3,
    },
  });
  async function location(name: string, managerId?: string) {
    return db.location.create({
      data: {
        organizationId,
        name,
        code: randomUUID(),
        type: "STORE",
        managerId,
      },
    });
  }
  const a = await location("A shipping store"),
    b = await location("B replenishment store", manager.id),
    c = await location("C receiving store", reader.id);
  const seed = async (
    locationId: string,
    quantityOnHand: number,
    quantityReserved: number,
    mode: "OVERRIDE" | "INHERIT",
    reorderPoint: number,
  ) =>
    db.inventoryLevel.create({
      data: {
        itemId: item.id,
        locationId,
        quantityOnHand,
        quantityReserved,
        quantityAvailable: quantityOnHand - quantityReserved,
        totalValue: quantityOnHand * 100,
        averageCost: 100,
        reorderPointMode: mode,
        reorderPoint,
      },
    });
  const la = await seed(a.id, 15, 13, "OVERRIDE", 0);
  const lb = await seed(b.id, 2, 0, "OVERRIDE", 5);
  const lc = await seed(c.id, 0, 0, "INHERIT", 0);
  return {
    organizationId,
    sku,
    itemId: item.id,
    adminId: admin.id,
    managerId: manager.id,
    readerId: reader.id,
    sites: { a: a.id, b: b.id, c: c.id },
    levels: { a: la.id, b: lb.id, c: lc.id },
  };
}

export async function shortageReader(
  organizationId: string,
  userId: string,
): Promise<
  Pick<
    RbacContext,
    "orgId" | "userId" | "roles" | "permissions" | "isSuperUser"
  >
> {
  const user = await db.user.findFirstOrThrow({
    where: { id: userId, organizationId },
    select: {
      roles: {
        where: { organizationId },
        select: { id: true, code: true, nameEn: true, permissions: true },
      },
    },
  });
  const roles = user.roles.map((role) => ({ ...role, name: role.nameEn }));
  const permissions = expandPermissions(
    roles.flatMap((role) => role.permissions),
  );
  return {
    orgId: organizationId,
    userId,
    roles,
    permissions,
    isSuperUser: hasRbacPermission(permissions, "*"),
  };
}
