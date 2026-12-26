import { db } from "@/prisma/db"
import { transitionStockTransfer } from "@/services/inventory/inventory-transfer-lifecycle.service"
import {
  command,
  expiry,
  lot,
  serialGroup,
  warehouse,
} from "@/services/inventory/__tests__/tracked-stock-transfer.fixture"
import { prepareTradeCustomer } from "./delivery-credit.fixture"

export async function assertTrackedTradeFixture() {
  const target = new URL(process.env.DATABASE_URL!)
  expect(process.env.NODE_ENV).toBe("test")
  const fixture = process.env.TRACKED_TRADE_TEST_DATABASE
  expect(fixture).toMatch(/^stoquify_(?:transfer_damage|tracked_trade)_test_[a-f0-9]{8}$/)
  expect([
    target.hostname,
    target.port,
    target.pathname,
    target.searchParams.get("schema") ?? "public",
  ]).toEqual(["127.0.0.1", process.env.TRACKED_TRADE_TEST_PORT, "/" + fixture, "public"])
  expect(
    await db.$queryRaw`SELECT current_database() AS database, inet_server_port() AS port, current_schema() AS schema,
    to_regclass('delivery_tracked_picks') IS NOT NULL AS installed`,
  ).toEqual([{ database: fixture, port: Number(target.port), schema: "public", installed: true }])
  expect(jest.isMockFunction(db.$transaction)).toBe(false)
}

export async function receivedAtB(mode: "lot" | "serial" = "serial", discount = 0) {
  const f = await warehouse(mode, discount)
  const identities =
    mode === "lot" ? [{ quantity: 3, batchNumber: lot, expiryDate: expiry }] : serialGroup("S1", "S2", "S3")
  const approval = await f.approved(identities)
  const shipped = (await transitionStockTransfer(command(approval, "DISPATCH", f.buyer.actorId))).transfer
  const received = (
    await transitionStockTransfer(command(shipped, "RECEIVE", f.reviewer.actorId, identities))
  ).transfer
  const trade = await prepareTradeCustomer({ ...f, locationId: f.to })
  await db.customer.update({ where: { id: trade.customerId }, data: { creditLimit: 1000 } })
  return { f, trade, received }
}
