import assert from "node:assert/strict"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PrismaClient } from "@prisma/client"

type Login = { email: string; password: string }
export type ShipmentScenario = {
  organizationId: string; locationId: string; orderId: string; orderNumber: string; itemId: string; customerId: string
  sales: Login; warehouse: Login; finance: Login; inspector: Login
}
export type ShipmentFixture = { split: ShipmentScenario; refused: ShipmentScenario }

export function shipmentManifest() {
  const file = path.resolve(process.env.M10B_SHIPMENT_BROWSER_MANIFEST ?? "")
  assert.equal(path.dirname(file), path.resolve(tmpdir()))
  assert.match(path.basename(file), /^stoquify-shipment-[a-f0-9-]+\.json$/)
  return file
}

export async function verifyShipmentDatabase(db: PrismaClient) {
  assert.equal(process.env.NODE_ENV, "test")
  const url = new URL(process.env.DATABASE_URL!)
  assert.deepEqual([url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"],
    ["127.0.0.1", "62386", "/stoquify_shipment_test_m10b_4f9d837a", "public"])
  assert.deepEqual(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`,
    [{ name: "stoquify_shipment_test_m10b_4f9d837a", port: 62386, schema: "public" }])
}
