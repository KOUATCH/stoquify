import { randomUUID } from "node:crypto"
import { Prisma } from "@prisma/client"
import { db } from "@/prisma/db"
import { canReceiveTransferAllocation } from "@/types/transferLifecycle"
import {
  postStockTransfer,
  transferInclude,
} from "../inventory-transfer.service"
import { transitionStockTransfer } from "../inventory-transfer-lifecycle.service"
import { listTransferCustody } from "../transfer-custody.service"
import { transferSiteAccess } from "../transfer-site-authority"
import { readTransferTracking } from "../transfer-tracking-read.service"
import { validateTransferSourceGroups } from "../transfer-tracking-selection"
import { fixture } from "./purchase-commercial-basis.fixture"
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture"
import {
  command,
  expiry,
  lot,
  serialGroup,
  warehouse,
  type Transfer,
} from "./tracked-stock-transfer.fixture"

const suite =
  process.env.RUN_TRANSFER_CUSTODY_POSTGRES_TESTS === "1"
    ? describe
    : describe.skip
const flag = "STOCK_TRANSFER_TRACKED_DISPATCH_ENABLED"
const bothSites = { source: true, destination: true }

async function evidence(t: Transfer) {
  const org = t.organizationId
  const itemIds = t.lines.map((l) => l.itemId)
  return Promise.all([
    db.stockTransfer.findUnique({
      where: { id: t.id },
      include: { lines: true },
    }),
    db.stockTransferAllocation.findMany({
      where: { organizationId: org },
      orderBy: { id: "asc" },
    }),
    db.stockTransferAllocationReceipt.findMany({
      where: { organizationId: org },
      orderBy: { id: "asc" },
    }),
    db.inventoryTransaction.findMany({
      where: { organizationId: org, referenceId: t.id },
      orderBy: { id: "asc" },
    }),
    db.inventoryLevel.findMany({
      where: { itemId: { in: itemIds } },
      orderBy: { id: "asc" },
    }),
    db.serialNumber.findMany({
      where: { organizationId: org },
      orderBy: { id: "asc" },
    }),
    db.businessEvent.count({ where: { organizationId: org } }),
    db.businessEventOutbox.count({ where: { organizationId: org } }),
    db.auditLog.count({ where: { organizationId: org, entityId: t.id } }),
    db.journalEntry.count({ where: { organizationId: org } }),
  ])
}

suite("verified intersite transfer custody on real PostgreSQL", () => {
  jest.setTimeout(150000)
  const previousFlag = process.env[flag]
  beforeAll(assertTransferCustodyPostgresFixture)
  beforeEach(() => {
    process.env[flag] = "true"
  })
  afterEach(() => {
    if (previousFlag === undefined) delete process.env[flag]
    else process.env[flag] = previousFlag
  })
  afterAll(() => db.$disconnect())

  it("keeps three identities and XAF 300 tied to their holders through approval, dispatch, replay and two partial receipts", async () => {
    const f = await warehouse()
    const t = await f.draft(2)
    const selection = command(
      t,
      "SUBMIT",
      f.buyer.actorId,
      serialGroup("S1", "S2"),
    )
    const submitted = (await transitionStockTransfer(selection)).transfer
    expect((await transitionStockTransfer(selection)).replayed).toBe(true)
    await expect(
      transitionStockTransfer({
        ...selection,
        lines: command(t, "SUBMIT", f.buyer.actorId, serialGroup("S1", "S3"))
          .lines,
      }),
    ).rejects.toThrow(/different|conflict/i)
    await expect(
      transitionStockTransfer(command(submitted, "APPROVE", f.buyer.actorId)),
    ).rejects.toThrow()
    const approved = (
      await transitionStockTransfer(
        command(submitted, "APPROVE", f.reviewer.actorId),
      )
    ).transfer
    expect(await f.position(t)).toEqual({
      source: [3, 300],
      transit: [0, 0],
      destination: [0, 0],
    })
    const dispatch = command(approved, "DISPATCH", f.buyer.actorId)
    const shipped = (await transitionStockTransfer(dispatch)).transfer
    expect((await transitionStockTransfer(dispatch)).replayed).toBe(true)
    const line = t.lines[0].id
    expect(await f.registry()).toEqual([
      ["S1", "IN_TRANSIT", null, line],
      ["S2", "IN_TRANSIT", null, line],
      ["S3", "AVAILABLE", f.locationId, null],
    ])
    expect(await f.position(t)).toEqual({
      source: [1, 100],
      transit: [2, 200],
      destination: [0, 0],
    })
    const receive = command(
      shipped,
      "RECEIVE",
      f.reviewer.actorId,
      serialGroup("S2"),
    )
    const first = (await transitionStockTransfer(receive)).transfer
    expect(first.status).toBe("PARTIALLY_RECEIVED")
    expect(await f.registry()).toEqual([
      ["S1", "IN_TRANSIT", null, line],
      ["S2", "AVAILABLE", f.to, null],
      ["S3", "AVAILABLE", f.locationId, null],
    ])
    expect(await f.position(t)).toEqual({
      source: [1, 100],
      transit: [1, 100],
      destination: [1, 100],
    })
    const history = await readTransferTracking(
      f.organizationId,
      t.id,
      bothSites,
    )
    expect(
      history.map((row) => [
        row.serialNumber,
        row.inTransitValue,
        row.receivedValue,
      ]),
    ).toEqual([
      ["S1", "100.00", "0.00"],
      ["S2", "0.00", "100.00"],
    ])
    for (const row of history)
      expect(row).toMatchObject({
        currency: "XAF",
        siteCurrency: "XAF",
        batchNumber: lot,
        expiryDate: expiry,
        sourceQuantity: 1,
        sourceValue: "100.00",
        destinationQuantity: 1,
        destinationValue: "100.00",
      })
    const movements = await db.inventoryTransaction.findMany({
      where: {
        organizationId: f.organizationId,
        referenceType: "STOCK_TRANSFER",
        referenceId: t.id,
      },
    })
    const outgoing = movements.find((m) => m.type === "TRANSFER_OUT")!
    const incoming = movements.find((m) => m.type === "TRANSFER_IN")!
    const dispatchProof = {
      id: outgoing.id,
      kind: "DISPATCH",
      occurredAt: outgoing.effectiveAt.toISOString(),
      quantity: 1,
      value: "100.00",
    }
    const receiptProof = {
      id: incoming.id,
      kind: "RECEIVE",
      occurredAt: incoming.effectiveAt.toISOString(),
      quantity: 1,
      value: "100.00",
    }
    expect(history.map((row) => row.movements)).toEqual([
      [dispatchProof],
      [dispatchProof, receiptProof],
    ])
    expect(await readTransferTracking(randomUUID(), t.id, bothSites)).toEqual(
      [],
    )
    const legacyQueue = await listTransferCustody(
      { organizationId: f.organizationId },
      f.reviewer,
    )
    expect(legacyQueue.rows.map((row) => row.transferId)).not.toContain(t.id)
    const before = await evidence(t)
    await expect(
      transitionStockTransfer({
        ...command(first, "RECEIVE", f.reviewer.actorId),
        lines: [{ lineId: line, quantity: 1 }],
      }),
    ).rejects.toThrow()
    expect((await transitionStockTransfer(receive)).replayed).toBe(true)
    await expect(
      transitionStockTransfer({
        ...receive,
        lines: command(
          shipped,
          "RECEIVE",
          f.reviewer.actorId,
          serialGroup("S1"),
        ).lines,
      }),
    ).rejects.toThrow()
    await expect(
      transitionStockTransfer(
        command(first, "RECEIVE", f.reviewer.actorId, serialGroup("S2")),
      ),
    ).rejects.toThrow()
    await expect(
      transitionStockTransfer(
        command(first, "RECEIVE", f.reviewer.actorId, serialGroup("S3")),
      ),
    ).rejects.toThrow()
    expect(await evidence(t)).toEqual(before)
    // Turning off admission must still allow a receiver to settle an existing shipment.
    process.env[flag] = "false"
    expect((await transitionStockTransfer(dispatch)).replayed).toBe(true)
    const finish = command(
      first,
      "RECEIVE",
      f.reviewer.actorId,
      serialGroup("S1"),
    )
    const received = (await transitionStockTransfer(finish)).transfer
    expect(received.status).toBe("COMPLETED")
    expect((await transitionStockTransfer(finish)).replayed).toBe(true)
    expect(await f.registry()).toEqual([
      ["S1", "AVAILABLE", f.to, null],
      ["S2", "AVAILABLE", f.to, null],
      ["S3", "AVAILABLE", f.locationId, null],
    ])
    expect(await f.position(t)).toEqual({
      source: [1, 100],
      transit: [0, 0],
      destination: [2, 200],
    })
    const proof = await db.stockTransferAllocationReceipt.findMany({
      where: { organizationId: f.organizationId },
      include: { allocation: { include: { serial: true } }, movement: true },
    })
    expect(proof).toHaveLength(2)
    for (const r of proof) {
      expect(r.movement).toMatchObject({
        referenceId: t.id,
        locationId: f.to,
        type: "TRANSFER_IN",
        batchNumber: lot,
        expiryDate: new Date(expiry),
      })
      expect(r.movement.serialNumbers).toContain(
        r.allocation.serial!.serialNumber,
      )
    }
  })

  it("shows each site manager their own balance and keeps shipment history available at both endpoints", async () => {
    const f = await warehouse()
    const approved = await f.approved(serialGroup("S1", "S2"))
    const shipped = (
      await transitionStockTransfer(
        command(approved, "DISPATCH", f.buyer.actorId),
      )
    ).transfer
    await transitionStockTransfer(
      command(shipped, "RECEIVE", f.reviewer.actorId, serialGroup("S1")),
    )
    const managers = [f.buyer.actorId, f.reviewer.actorId]
    await db.role.create({
      data: {
        organizationId: f.organizationId,
        code: "branch_manager",
        nameEn: "Site manager",
        permissions: ["inventory.levels.read"],
        users: { connect: managers.map((id) => ({ id })) },
      },
    })
    await db.location.update({
      where: { id: f.locationId },
      data: { managerId: f.buyer.actorId },
    })
    await db.location.update({
      where: { id: f.to },
      data: { managerId: f.reviewer.actorId },
    })
    async function managerView(userId: string) {
      const actor = await db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { roles: { select: { code: true } } },
      })
      const sites = await transferSiteAccess(
        { userId, roles: actor.roles, isSuperUser: false },
        f.organizationId,
        shipped,
      )
      return {
        sites,
        rows: await readTransferTracking(f.organizationId, shipped.id, sites),
      }
    }
    const source = await managerView(f.buyer.actorId)
    const destination = await managerView(f.reviewer.actorId)
    expect(source.sites).toEqual({ source: true, destination: false })
    expect(destination.sites).toEqual({ source: false, destination: true })
    expect(source.rows).toHaveLength(2)
    expect(destination.rows).toHaveLength(2)
    for (const row of source.rows) {
      expect(row).toMatchObject({
        sourceQuantity: 1,
        sourceValue: "100.00",
        destinationQuantity: null,
        destinationValue: null,
      })
    }
    for (const row of destination.rows) {
      expect(row).toMatchObject({
        sourceQuantity: null,
        sourceValue: null,
        destinationQuantity: 1,
        destinationValue: "100.00",
      })
    }
    expect(source.rows.map((row) => row.movements)).toEqual(
      destination.rows.map((row) => row.movements),
    )
    expect(
      source.rows.map((row) => [
        row.serialNumber,
        row.inTransitQuantity,
        row.inTransitValue,
      ]),
    ).toEqual([
      ["S1", 0, "0.00"],
      ["S2", 1, "100.00"],
    ])
    await db.location.update({
      where: { id: f.to },
      data: { managerId: null },
    })
    expect(await managerView(f.reviewer.actorId)).toEqual({
      sites: { source: false, destination: false },
      rows: [],
    })
  })

  it("holds expired and currency-mismatched custody while a valid serial on the same line can still be received", async () => {
    const f = await warehouse()
    const day = 86_400_000
    const shortExpiry = new Date(Date.now() + day).toISOString().slice(0, 10)
    const arrival = new Date(Date.now() + 2 * day)
    const shortDated = {
      batchNumber: "Short-dated lot",
      expiryDate: shortExpiry,
      serialNumbers: ["S4"],
    }
    await f.purchase(1, 0, shortDated)
    const t = await f.approved([
      ...serialGroup("S1"),
      { quantity: 1, ...shortDated },
    ])
    const shipped = (
      await transitionStockTransfer(command(t, "DISPATCH", f.buyer.actorId))
    ).transfer
    const read = () => readTransferTracking(f.organizationId, t.id, bothSites)
    const eligible = (rows: Awaited<ReturnType<typeof read>>) =>
      rows
        .filter(canReceiveTransferAllocation)
        .map((row) => row.serialNumber)
        .sort()
    expect(eligible(await read())).toEqual(["S1", "S4"])

    // Keep the fixture's open accounting period valid for the simulated arrival across year-end.
    if (arrival.getUTCFullYear() !== new Date().getUTCFullYear()) {
      await db.fiscalYear.updateMany({
        where: { organizationId: f.organizationId },
        data: { endDate: arrival },
      })
      await db.accountingPeriod.updateMany({
        where: { organizationId: f.organizationId },
        data: { endDate: arrival },
      })
    }
    // Advance only the application clock. PostgreSQL and the Prisma client's I/O timers stay live.
    jest.useFakeTimers({
      now: arrival,
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    })
    try {
      const mixed = await read()
      expect(eligible(mixed)).toEqual(["S1"])
      expect(mixed.find((row) => row.serialNumber === "S4")).toMatchObject({
        receiptHold: "EXPIRED",
        inTransitQuantity: 1,
      })
      const before = await evidence(t)
      await expect(
        transitionStockTransfer(
          command(shipped, "RECEIVE", f.reviewer.actorId, [
            { quantity: 1, ...shortDated },
          ]),
        ),
      ).rejects.toThrow(/expired/i)
      expect(await evidence(t)).toEqual(before)

      await db.organization.update({
        where: { id: f.organizationId },
        data: { currency: "EUR" },
      })
      const changed = await read()
      expect(eligible(changed)).toEqual([])
      for (const row of changed)
        expect(row).toMatchObject({
          receiptHold: "CURRENCY_CHANGED",
          currency: "XAF",
          siteCurrency: "EUR",
        })
      await expect(
        transitionStockTransfer(
          command(shipped, "RECEIVE", f.reviewer.actorId, serialGroup("S1")),
        ),
      ).rejects.toThrow(/currency/i)
      expect(await evidence(t)).toEqual(before)

      await db.organization.update({
        where: { id: f.organizationId },
        data: { currency: "XAF" },
      })
      const received = (
        await transitionStockTransfer(
          command(shipped, "RECEIVE", f.reviewer.actorId, serialGroup("S1")),
        )
      ).transfer
      expect(received.status).toBe("PARTIALLY_RECEIVED")
      const after = await read()
      expect(eligible(after)).toEqual([])
      const accepted = after.find((row) => row.serialNumber === "S1")
      expect(accepted).toMatchObject({
        receivedQuantity: 1,
        receivedValue: "100.00",
        inTransitQuantity: 0,
      })
      expect(accepted?.receiptHold).toBeUndefined()
      expect(after.find((row) => row.serialNumber === "S4")).toMatchObject({
        receiptHold: "EXPIRED",
        inTransitQuantity: 1,
        inTransitValue: "100.00",
        receivedQuantity: 0,
      })
      expect(await f.position(t)).toEqual({
        source: [2, 200],
        transit: [1, 100],
        destination: [1, 100],
      })
    } finally {
      jest.useRealTimers()
    }
  })

  it("prevents a picker from approving their own identities and requires new approval after a destination change", async () => {
    const f = await warehouse()
    const role = await db.role.findFirstOrThrow({
      where: { organizationId: f.organizationId },
    })
    const independent = await db.user.create({
      data: {
        organizationId: f.organizationId,
        email: randomUUID() + "@example.invalid",
        firstName: "Warehouse",
        lastName: "Approver",
        isActive: true,
        emailVerified: true,
        isVerified: true,
        mfaBackupCodes: [],
        roles: { connect: { id: role.id } },
      },
    })
    const draft = await f.draft(1)
    const submitted = (
      await transitionStockTransfer(
        command(draft, "SUBMIT", f.reviewer.actorId, serialGroup("S1")),
      )
    ).transfer
    const awaitingReview = await evidence(submitted)
    await expect(
      transitionStockTransfer(
        command(submitted, "APPROVE", f.reviewer.actorId),
      ),
    ).rejects.toThrow()
    expect(await evidence(submitted)).toEqual(awaitingReview)
    const approved = (
      await transitionStockTransfer(
        command(submitted, "APPROVE", independent.id),
      )
    ).transfer
    // Model a stored edit by a historical importer after the supervisor's approval.
    const other = await db.location.create({
      data: {
        organizationId: f.organizationId,
        name: "Alternate receiving site",
        code: randomUUID(),
        type: "STORE",
      },
    })
    const changed = await db.stockTransfer.update({
      where: { id: approved.id },
      data: { toLocationId: other.id },
      include: transferInclude,
    })
    const afterEdit = await evidence(changed)
    await expect(
      transitionStockTransfer(command(changed, "DISPATCH", f.buyer.actorId)),
    ).rejects.toThrow()
    expect(await evidence(changed)).toEqual(afterEdit)
  })

  it("moves lot quantities with exact carrying value and consumes the final rounding residual", async () => {
    const f = await warehouse("lot")
    const group = (quantity: number) => [
      { quantity, batchNumber: lot, expiryDate: expiry },
    ]
    const t = await f.approved(group(3))
    // Expiry is a calendar date. Exercise the actual stock validator on a
    // non-UTC database connection even when the developer runs PostgreSQL in UTC.
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Paris'`
      const policy = await tx.item.findUniqueOrThrow({
        where: { id: f.itemId },
      })
      const picked = await validateTransferSourceGroups(
        tx,
        t,
        {
          lineId: t.lines[0].id,
          quantity: 3,
          allocations: group(3),
        },
        policy,
        new Date(),
        { lots: new Map(), serials: new Set() },
      )
      expect(picked).toHaveLength(1)
    })
    expect((await f.position(t)).source).toEqual([3, 299.99])
    let current = (
      await transitionStockTransfer(command(t, "DISPATCH", f.buyer.actorId))
    ).transfer
    for (let received = 1; received <= 3; received++) {
      current = (
        await transitionStockTransfer(
          command(current, "RECEIVE", f.reviewer.actorId, group(1)),
        )
      ).transfer
      const state = await f.position(t)
      expect(state.source).toEqual([0, 0])
      expect(state.transit[0]).toBe(3 - received)
      expect(state.destination[0]).toBe(received)
      expect(
        new Prisma.Decimal(state.transit[1])
          .plus(state.destination[1])
          .toFixed(2),
      ).toBe("299.99")
    }
    expect(current.status).toBe("COMPLETED")
    expect(await f.position(t)).toEqual({
      source: [0, 0],
      transit: [0, 0],
      destination: [3, 299.99],
    })
    const proof = await db.stockTransferAllocationReceipt.findMany({
      where: { organizationId: f.organizationId },
      include: { allocation: true },
    })
    expect(proof).toHaveLength(3)
    expect(proof.map((r) => r.value.toFixed(2)).sort()).toEqual([
      "100.00",
      "100.00",
      "99.99",
    ])
    expect(
      proof.every(
        (r) =>
          r.allocation.serialId === null && r.allocation.batchNumber === lot,
      ),
    ).toBe(true)
  })

  it.each(["serial", "lot"] as const)(
    "holds %s custody when an unidentified sale and replacement restore only the aggregate balance",
    async (mode) => {
      const f = await warehouse(mode)
      const group =
        mode === "serial"
          ? serialGroup("S1")
          : [{ quantity: 1, batchNumber: lot, expiryDate: expiry }]
      const approved = await f.approved(group)
      const candidate = await f.draft(1)
      // Historical quantity-only movements cannot establish which original unit was sold.
      const at = new Date()
      const replacementTime = new Date(at.getTime() + 1)
      const common = {
        organizationId: f.organizationId,
        itemId: f.itemId,
        locationId: f.locationId,
        createdById: f.buyer.actorId,
        unitCost: 100,
        totalCost: 100,
        serialNumbers: [],
        timeProvenance: "EXPLICIT_SOURCE_TIME" as const,
      }
      await db.inventoryTransaction.createMany({
        data: [
          {
            ...common,
            type: "SALE",
            quantity: -1,
            balanceAfter: 2,
            effectiveAt: at,
            recordedAt: at,
          },
          {
            ...common,
            type: "ADJUSTMENT_IN",
            quantity: 1,
            balanceAfter: 3,
            effectiveAt: replacementTime,
            recordedAt: replacementTime,
          },
        ],
      })
      const before = await evidence(approved)
      expect((await f.position(approved)).source).toEqual([
        3,
        mode === "serial" ? 300 : 299.99,
      ])
      await expect(
        transitionStockTransfer(
          command(candidate, "SUBMIT", f.buyer.actorId, group),
        ),
      ).rejects.toThrow()
      await expect(
        transitionStockTransfer(command(approved, "DISPATCH", f.buyer.actorId)),
      ).rejects.toThrow()
      expect(await evidence(approved)).toEqual(before)
      expect(await f.registry()).toEqual(
        mode === "serial"
          ? ["S1", "S2", "S3"].map((sn) => [
              sn,
              "AVAILABLE",
              f.locationId,
              null,
            ])
          : [],
      )
    },
  )

  it("serializes competing transfers and competing receivers of a single identity", async () => {
    const f = await warehouse()
    const a = await f.approved(serialGroup("S1")),
      b = await f.approved(serialGroup("S1"))
    const dispatches = await Promise.allSettled(
      [a, b].map((t) =>
        transitionStockTransfer(command(t, "DISPATCH", f.buyer.actorId)),
      ),
    )
    const winners = dispatches.filter((r) => r.status === "fulfilled")
    expect(winners).toHaveLength(1)
    expect(dispatches.filter((r) => r.status === "rejected")).toHaveLength(1)
    if (winners[0].status !== "fulfilled")
      throw new Error("Expected a committed transfer")
    const shipped = winners[0].value.transfer
    expect(await f.position(shipped)).toEqual({
      source: [2, 200],
      transit: [1, 100],
      destination: [0, 0],
    })
    const receipts = await Promise.allSettled(
      [f.buyer.actorId, f.reviewer.actorId].map((actor) =>
        transitionStockTransfer(
          command(shipped, "RECEIVE", actor, serialGroup("S1")),
        ),
      ),
    )
    expect(receipts.map((r) => r.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ])
    expect(await f.position(shipped)).toEqual({
      source: [2, 200],
      transit: [0, 0],
      destination: [1, 100],
    })
    expect(
      await db.stockTransferAllocation.count({
        where: { organizationId: f.organizationId },
      }),
    ).toBe(1)
    expect(
      await db.stockTransferAllocationReceipt.count({
        where: { organizationId: f.organizationId },
      }),
    ).toBe(1)
  })

  it("preserves active custody on direct posting attempts, foreign-tenant commands, wrong-site scans and expired source stock", async () => {
    const f = await warehouse()
    const t = await f.approved(serialGroup("S1"))
    const direct = await f.draft(1)
    await expect(
      postStockTransfer({
        organizationId: f.organizationId,
        transferId: direct.id,
        approvedById: f.reviewer.actorId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow(/custody/i)
    const dispatch = command(t, "DISPATCH", f.buyer.actorId)
    const before = await evidence(t)
    await expect(
      transitionStockTransfer({ ...dispatch, locationId: f.to }),
    ).rejects.toThrow()
    const foreign = await fixture()
    await expect(
      transitionStockTransfer({
        ...dispatch,
        organizationId: foreign.organizationId,
        actorId: foreign.buyer.actorId,
      }),
    ).rejects.toThrow()
    process.env[flag] = "false"
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow()
    expect(await evidence(t)).toEqual(before)
    process.env[flag] = "true"
    // The approved source serial was moved after picking; dispatch must re-read its holder.
    await db.serialNumber.updateMany({
      where: { organizationId: f.organizationId, serialNumber: "S1" },
      data: { locationId: f.to },
    })
    let held = await evidence(t)
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow()
    expect(await evidence(t)).toEqual(held)
    // The source registry now records this unit as expired and unavailable.
    await db.serialNumber.updateMany({
      where: { organizationId: f.organizationId, serialNumber: "S1" },
      data: {
        locationId: f.locationId,
        status: "EXPIRED",
        expiryDate: new Date("2020-01-01T00:00:00Z"),
      },
    })
    held = await evidence(t)
    await expect(transitionStockTransfer(dispatch)).rejects.toThrow()
    expect(await evidence(t)).toEqual(held)
  })

  it("rolls back a real failed posting before custody or balances can diverge and allows an exact retry", async () => {
    const f = await warehouse(),
      t = await f.approved(serialGroup("S1", "S2"))
    const dispatch = command(t, "DISPATCH", f.buyer.actorId)
    const failing = db.$extends({
      query: {
        inventoryTransaction: {
          async create({ args, query }) {
            const movement = await query(args)
            if (args.data.referenceId === t.id)
              throw new Error("Injected after the real stock movement")
            return movement
          },
        },
      },
    })
    const before = await evidence(t)
    await expect(
      transitionStockTransfer(dispatch, failing as unknown as typeof db),
    ).rejects.toThrow("Injected after the real stock movement")
    expect(await evidence(t)).toEqual(before)
    const shipped = (await transitionStockTransfer(dispatch)).transfer
    const receive = command(
      shipped,
      "RECEIVE",
      f.reviewer.actorId,
      serialGroup("S2"),
    )
    const inTransit = await evidence(t)
    await expect(
      transitionStockTransfer(receive, failing as unknown as typeof db),
    ).rejects.toThrow("Injected after the real stock movement")
    expect(await evidence(t)).toEqual(inTransit)
    await transitionStockTransfer(receive)
    expect(await f.position(t)).toEqual({
      source: [1, 100],
      transit: [1, 100],
      destination: [1, 100],
    })
  })
})
