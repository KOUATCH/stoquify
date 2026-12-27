"use strict"

// These retained verification runs exercise deliberate stockouts and inconsistent
// source data. Reject other targets before connecting or entering a cleanup block.
const { assertDisposableDatabaseTarget, assertDisposableDatabaseIdentity } = require("./disposable-fixture-guard.js")

function commandCenterTarget(state, phase) {
  const prefix = { 7: "stoquify_local_command_center_e2e_", 9: "stoquify_replay_command_center_phase9_", 10: "stoquify_replay_command_center_phase10_" }[phase]
  if (!prefix || !state.database.startsWith(prefix) || !/^[a-f0-9]{10}$/.test(state.database.slice(prefix.length))) {
    throw new Error("Unexpected command center fixture database")
  }
  const connection = assertDisposableDatabaseTarget(state.url, [state.database])
  if (new URL(connection.url).username !== "codex_fixture") throw new Error("Unexpected command center fixture account")
  return connection.url
}

function retentionTarget(target) {
  if (target.host !== "localhost" || target.user !== "retention_fixture" || !Number.isInteger(target.port) ||
      target.port < 1 || target.port > 65535 || !/^stoquify_pos_audit_20261018_[a-f0-9]+$/.test(target.database)) {
    throw new Error("Unexpected retention fixture target")
  }
  const url = `postgresql://retention_fixture@localhost:${target.port}/${target.database}?schema=public`
  return assertDisposableDatabaseTarget(url, [target.database]).url
}

function retentionLevel(fixture) {
  const suffix = /^p08-manager-([a-f0-9]{12})$/.exec(fixture.organizationId)?.[1]
  if (!suffix || fixture.itemId !== "p08-item-" + suffix || fixture.locationId !== "p08-location-" + suffix) {
    throw new Error("Unexpected retention fixture stock identity")
  }
  return { itemId_locationId: { itemId: fixture.itemId, locationId: fixture.locationId } }
}

async function verifyRetentionSql(sql, target) {
  retentionTarget(target)
  const { rows } = await sql.query("SELECT current_database() AS name, current_user AS role")
  if (rows[0]?.name !== target.database || rows[0]?.role !== target.user) throw new Error("Unexpected retention SQL identity")
}

async function verifySalesFixture(db, id, url) {
  if (!/^[a-f0-9]{10}$/.test(id)) throw new Error("Invalid sales fixture ID")
  const name = "stoquify_auth_sales_20261108_" + id
  const connection = assertDisposableDatabaseTarget(url, [name])
  const target = new URL(connection.url)
  if (target.username !== "sales_accounting_fixture" || target.hostname !== "127.0.0.1" || Number(target.port) < 1024) {
    throw new Error("Unexpected sales fixture target")
  }
  const [actual] = await db.$queryRaw`SELECT current_database() AS name, current_user AS role,
    host(inet_server_addr()) AS address, inet_server_port() AS port, current_schema() AS schema`
  if (actual?.name !== name || actual.role !== target.username || actual.schema !== "public" ||
      actual.address !== target.hostname || actual.port !== Number(target.port)) {
    throw new Error("Unexpected sales fixture database identity")
  }
}

module.exports = { commandCenterTarget, retentionTarget, retentionLevel, verifyRetentionSql, verifySalesFixture, assertDisposableDatabaseIdentity }
