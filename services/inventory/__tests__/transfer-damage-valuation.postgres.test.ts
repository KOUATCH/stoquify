import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { reconcileInventoryClass3 } from "../inventory-reconciliation.service"
import { recordTransferDamage } from "../transfer-damage.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { transferDamageFixture } from "./transfer-damage.fixture"
import { command, serialGroup } from "./tracked-stock-transfer.fixture"
import { getInventoryStats } from "../inventory-read.service"
import { getInventoryCashSnapshot } from "@/services/snapshots/inventory-cash-snapshot.service"
import { getBranchOperatingSnapshot } from "@/services/snapshots/branch-operating-snapshot.service"
import { readInventoryCataloguePage } from "@/services/item/inventory-catalogue-page.service"
import { recordTransferShortage } from "../transfer-shortage.service"
import { transferShortageFixture } from "./transfer-shortage.fixture"
import type { TransferDamageCommand } from "@/types/transferDamage"

const suite = process.env.RUN_TRANSFER_DAMAGE_POSTGRES === "1" ? describe : describe.skip
suite("value of damaged stock in management reporting and class 3 close", () => {
  beforeAll(async () => {
    const target = process.env.TRANSFER_DAMAGE_TEST_DATABASE
    const url = new URL(process.env.DATABASE_URL!)
    expect(target).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/)
    expect([process.env.NODE_ENV, url.hostname, url.port, url.pathname, url.searchParams.get("schema") ?? "public"]).toEqual([
      "test", "127.0.0.1", process.env.TRANSFER_DAMAGE_TEST_PORT, "/" + target, "public",
    ])
    expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`)
      .toEqual([{ name: target, port: Number(url.port), schema: "public" }])
    expect(process.env.TRACKED_TRANSFER_DAMAGE_ENABLED).toBe("true")
  })
  afterAll(() => db.$disconnect())

  it("retains XAF 300 through receipt and inspection, then reports the approved XAF 100 loss once", async () => {
    const f = await transferDamageFixture()
    await db.chartOfAccount.updateMany({
      where: { organizationId: f.organizationId, mappingKey: "INVENTORY" }, data: { syscohadaClass: "3" },
    })
    const report = (recordedThrough = new Date()) => reconcileInventoryClass3({
      organizationId: f.organizationId, currency: "XAF", periodId: f.periodId, recordedThrough,
    })
    const target = { organizationId: f.organizationId, transferId: f.transfer.id }
    async function act(allocationId: string, actor: typeof f.receiver, decision:
      Pick<Extract<TransferDamageCommand, { operation: "INTAKE" }>, "operation" | "quantity"> |
      Pick<Exclude<TransferDamageCommand, { operation: "INTAKE" }>, "operation" | "caseId">) {
      const t = await db.stockTransfer.findUniqueOrThrow({ where: { id: f.transfer.id }, select: { updatedAt: true } })
      return recordTransferDamage({ ...target, ...decision, allocationId, expectedUpdatedAt: t.updatedAt.toISOString(),
        reason: "Documented synthetic inspection", requestId: randomUUID() }, actor)
    }
    const assertClose = (r: Awaited<ReturnType<typeof report>>, value: string, transit: string, held: string) => {
      expect(r).toMatchObject({ status: "PASSED", inventoryValue: value, ledgerClass3Value: value, driftAmount: "0.00",
        transferCustody: { inTransitValue: transit, quarantinedValue: held }, failures: [],
        rollForward: { closingInventoryValue: value, inventoryRollForwardVariance: "0.00", ledgerRollForwardVariance: "0.00" } })
    }
    assertClose(await report(), "300.00", "300.00", "0.00")
    await transitionStockTransfer(command(f.transfer, "RECEIVE", f.receiverId, serialGroup(f.sound.serial)))
    const released = await act(f.releasable.allocationId, f.receiver, { operation: "INTAKE", quantity: "1" })
    const discarded = await act(f.discardable.allocationId, f.receiver, { operation: "INTAKE", quantity: "1" })
    const atInspection = new Date()
    const inspected = await report(atInspection)
    assertClose(inspected, "300.00", "0.00", "200.00")
    expect((await getInventoryStats(f.organizationId)).totalValue).toBe(300)
    const site = { organizationId: f.organizationId, locationId: f.destination }
    expect((await getInventoryCashSnapshot(site)).metrics).toMatchObject({ quantityAvailable: 1, inventoryValue: 300 })
    expect((await getBranchOperatingSnapshot(site)).metrics.inventoryValue).toBe(300)
    const previousPolicy = process.env.SITE_SHORTAGE_POLICY_ENABLED
    try {
      process.env.SITE_SHORTAGE_POLICY_ENABLED = "true"
      const catalogue = await readInventoryCataloguePage({
        orgId: f.organizationId, userId: f.managerId, roles: [], permissions: ["inventory.items.read", "inventory.levels.read"], isSuperUser: false,
      }, { q: "", stock: "all", page: 1, pageSize: 25 })
      expect(catalogue).toMatchObject({ totalValue: 300, totalProfit: 50 })
      expect(catalogue.items[0].siteStockSummary).toMatchObject({ stock: 1, available: 1, value: 300, quarantinedValue: 200 })
    } finally {
      if (previousPolicy === undefined) delete process.env.SITE_SHORTAGE_POLICY_ENABLED
      else process.env.SITE_SHORTAGE_POLICY_ENABLED = previousPolicy
    }
    await act(f.releasable.allocationId, f.manager, { operation: "RELEASE", caseId: released.caseId })
    await act(f.discardable.allocationId, f.manager, { operation: "REQUEST_DISCARD", caseId: discarded.caseId })
    assertClose(await report(), "300.00", "0.00", "100.00")
    await act(f.discardable.allocationId, f.finance, { operation: "WRITE_OFF", caseId: discarded.caseId })
    assertClose(await report(), "200.00", "0.00", "0.00")
    expect((await getInventoryStats(f.organizationId)).totalValue).toBe(200)
    const historical = await report(atInspection)
    expect([historical.reportHash, historical.evidenceHash]).toEqual([inspected.reportHash, inspected.evidenceHash])
  }, 180_000)
  it("keeps an investigated shortage in transit until Finance posts the loss", async () => {
    const f = await transferShortageFixture()
    await db.chartOfAccount.updateMany({
      where: { organizationId: f.organizationId, mappingKey: "INVENTORY" }, data: { syscohadaClass: "3" },
    })
    const report = () => reconcileInventoryClass3({ organizationId: f.organizationId, periodId: f.periodId, currency: "XAF" })
    async function review(actor: typeof f.receiver, operation: "REPORT" | "CONFIRM" | "WRITE_OFF", caseId?: string) {
      const { updatedAt } = await db.stockTransfer.findUniqueOrThrow({ where: { id: f.missing.transferId } })
      return recordTransferShortage({ organizationId: f.organizationId, transferId: f.missing.transferId, allocationId: f.missing.allocationId,
        expectedUpdatedAt: updatedAt.toISOString(), requestId: randomUUID(), reason: "Documented missing unit",
        operation, ...(operation === "REPORT" ? { quantity: "1" } : { caseId }) }, actor)
    }
    const shortage = await review(f.receiver, "REPORT")
    await review(f.manager, "CONFIRM", shortage.caseId)
    expect(await report()).toMatchObject({ status: "PASSED", inventoryValue: "300.00",
      transferCustody: { inTransitValue: "200.00", quarantinedValue: "0.00" } })
    await review(f.finance, "WRITE_OFF", shortage.caseId)
    expect(await report()).toMatchObject({ status: "PASSED", inventoryValue: "200.00", ledgerClass3Value: "200.00",
      transferCustody: { inTransitValue: "100.00", quarantinedValue: "0.00" } })
  }, 180_000)
})
