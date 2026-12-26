import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import {
  fixture,
  approvedOrder,
  receiptCommand,
} from "@/services/inventory/__tests__/purchase-commercial-basis.fixture"
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service"
import { createDeliveryOrder } from "../delivery-order.service"

export async function deliveryCreditFixture() {
  const base = await fixture()
  const purchase = await approvedOrder(base, 0, 0)
  await confirmPurchaseReceiving(await receiptCommand(base, purchase, 5), base.reviewer)
  return prepareTradeCustomer(base)
}

export async function prepareTradeCustomer({organizationId, locationId, itemId}: {organizationId: string; locationId: string; itemId: string}) {
  const tax = await db.taxRate.create({ data: { organizationId, nameEn: "Fixture sales tax", rate: 20 } })
  await db.item.update({ where: { id: itemId }, data: { sellingPrice: 60, taxRateId: tax.id } })
  const customer = await db.customer.create({
    data: { organizationId, name: "Credit fixture customer", creditLimit: 100 },
  })
  await db.customerLocation.create({ data: { organizationId, customerId: customer.id, locationId, source: "MANUAL" } })
  const accounts = [
    { mappingKey: "COGS", type: "EXPENSE", normalBalance: "DEBIT" },
    { mappingKey: "ACCOUNTS_RECEIVABLE", type: "ASSET", normalBalance: "DEBIT" },
    { mappingKey: "SALES_REVENUE", type: "REVENUE", normalBalance: "CREDIT" },
    { mappingKey: "OUTPUT_VAT", type: "LIABILITY", normalBalance: "CREDIT" },
  ] as const
  await db.chartOfAccount.createMany({
    data: accounts.map((account) => ({
      ...account,
      organizationId,
      code: account.mappingKey,
      nameEn: account.mappingKey,
      currency: "XAF",
    })),
  })
  await db.journal.create({
    data: { organizationId, code: "FIXTURE_SALES", nameEn: "Fixture sales journal", type: "SALES", isDefault: true },
  })
  async function actor(code: string, permissions: string[]) {
    const role = await db.role.create({
      data: { organizationId, code, nameEn: code, permissions: ["dashboard.read", ...permissions] },
    })
    const user = await db.user.create({
      data: {
        organizationId,
        email: randomUUID() + "@example.invalid",
        firstName: code,
        lastName: "Delivery",
        emailVerified: true,
        isVerified: true,
        mfaBackupCodes: [],
        roles: { connect: { id: role.id } },
      },
    })
    const session = await db.session.create({
      data: {
        userId: user.id,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
        assuranceOrganizationId: organizationId,
        assuranceLevel: 1,
        assuranceMethod: "password",
        assuranceVerifiedAt: new Date(),
      },
    })
    return { organizationId, actorId: user.id, sessionId: session.id, sessionToken: session.token, roleId: role.id }
  }
  const sales = await actor("DELIVERY_SALES", [
    "sales.orders.read",
    "sales.orders.create",
    "sales.orders.update",
    "customers.read",
  ])
  const warehouse = await actor("DELIVERY_WAREHOUSE", [
    "sales.orders.read",
    "inventory.levels.read",
    "inventory.levels.adjust",
  ])
  const billing = await actor("DELIVERY_FINANCE", [
    "sales.orders.read",
    "accounting.journal.read",
    "accounting.journal.post",
  ])
  const denied = await actor("DELIVERY_VIEW", ["sales.orders.read"])
  const otherSiteManager = await actor("branch_manager", [
    "sales.orders.create",
    "sales.orders.read",
    "sales.orders.update",
    "inventory.levels.adjust",
  ])
  const otherSite = await db.location.create({
    data: {
      organizationId,
      name: "Other delivery site",
      type: "STORE",
      code: randomUUID(),
      managerId: otherSiteManager.actorId,
    },
  })
  return {
    organizationId,
    customerId: customer.id,
    locationId,
    itemId,
    sales,
    warehouse,
    billing,
    denied,
    otherSiteManager,
    otherLocationId: otherSite.id,
  }
}

export type DeliveryFixture = Awaited<ReturnType<typeof deliveryCreditFixture>>
export async function deliveryDraft(f: DeliveryFixture, quantity = "1") {
  return (
    await createDeliveryOrder({
      ...f.sales,
      commandId: randomUUID(),
      customerId: f.customerId,
      locationId: f.locationId,
      lines: [{ itemId: f.itemId, quantity }],
    })
  ).order
}
