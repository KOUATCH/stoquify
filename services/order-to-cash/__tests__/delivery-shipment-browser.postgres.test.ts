import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { db } from "@/prisma/db"
import { confirmDeliveryOrder } from "../delivery-order.service"
import { shipmentManifest, verifyShipmentDatabase, type ShipmentFixture } from "@/tests/e2e/trade-shipment-fixture"
import { createBrowserCredentials } from "./delivery-browser-credential.fixture"
import { deliveryDraft } from "./delivery-credit.fixture"
import { shipmentTradeFixture } from "./delivery-shipment.fixture"

const seed = process.env.RUN_M10B_SHIPMENT_BROWSER_SEED === "1" ? it : it.skip
seed("prepares two independently reserved ten-unit orders and separate authenticated shipment actors", async () => {
  await verifyShipmentDatabase(db)
  const file = shipmentManifest()
  async function scenario() {
    const f = await shipmentTradeFixture()
    const draft = await deliveryDraft(f, "10")
    const { order, creditHold } = await confirmDeliveryOrder({ ...f.sales, salesOrderId: draft.id, expectedVersion: draft.version, commandId: randomUUID() })
    expect(creditHold).toBeFalsy()
    expect(order.status).toBe("CONFIRMED")
    const sales = await createBrowserCredentials(f.sales, ["sales.orders.cancel"])
    const warehouse = await createBrowserCredentials(f.warehouse, [])
    const finance = await createBrowserCredentials(f.billing, ["finance.receivables.read"])
    const inspector = await createBrowserCredentials(f.denied, ["inventory.levels.adjust", "inventory.adjust.approve"])
    return { organizationId: f.organizationId, locationId: f.locationId, orderId: order.id, orderNumber: order.orderNumber,
      itemId: f.itemId, customerId: f.customerId, sales, warehouse, finance, inspector }
  }
  const fixture: ShipmentFixture = { split: await scenario(), refused: await scenario() }
  expect(fixture.split.organizationId).not.toBe(fixture.refused.organizationId)
  await writeFile(file, JSON.stringify(fixture), { flag: "wx", mode: 0o600 })
}, 180_000)
