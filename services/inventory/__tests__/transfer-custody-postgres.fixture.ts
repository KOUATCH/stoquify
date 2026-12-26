import assert from "node:assert/strict"
import { db } from "@/prisma/db"

export async function assertTransferCustodyPostgresFixture() {
  const name = process.env.TRANSFER_CUSTODY_TEST_DATABASE ?? ""
  const port = process.env.TRANSFER_CUSTODY_TEST_PORT ?? ""
  const url = new URL(process.env.DATABASE_URL ?? "")
  assert.equal(process.env.NODE_ENV, "test")
  assert.equal(process.env.RUN_TRANSFER_CUSTODY_POSTGRES_TESTS, "1")
  assert.match(name, /^stoquify_(?:pos_audit|transfer_test)_[a-z0-9_]+$/)
  assert.match(port, /^[1-9]\d{0,4}$/)
  assert.ok(Number(port) <= 65535)
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol))
  assert.equal(url.hostname, "127.0.0.1")
  assert.equal(url.port, port)
  assert.equal(url.pathname, "/" + name)
  assert.equal(url.searchParams.get("schema") ?? "public", "public")
  const identity = await db.$queryRaw<Array<{ name: string; port: number; schema: string }>>
    `SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`
  assert.deepEqual(identity, [{ name, port: Number(port), schema: "public" }])
}
