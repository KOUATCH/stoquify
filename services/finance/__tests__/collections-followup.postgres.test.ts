import { randomUUID } from "node:crypto"
jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
import { db } from "@/prisma/db"
import {
  collectionsFollowupFixture,
  collectionsPayment,
  reverseCollectionsPayment,
} from "./collections-followup.fixture"
import {
  listCollectionsFollowups,
  readCollectionsFollowup,
  saveCollectionsFollowup,
} from "../collections-followup.service"

const suite = process.env.RUN_M13_COLLECTIONS_POSTGRES === "1" ? describe : describe.skip
suite("document-bound collections follow-up in PostgreSQL", () => {
  jest.setTimeout(240000)
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!)
    expect([
      process.env.NODE_ENV,
      url.hostname,
      url.port,
      url.pathname,
      url.searchParams.get("schema") ?? "public",
    ]).toEqual(["test", "127.0.0.1", "62386", "/stoquify_delivery_test_m08a_c780f563", "public"])
    expect(
      await db.$queryRaw`SELECT current_database() db,inet_server_port() port,current_schema() schema,to_regclass('collections_followup_revisions') IS NOT NULL ready`,
    ).toEqual([{ db: "stoquify_delivery_test_m08a_c780f563", port: 62386, schema: "public", ready: true }])
    expect(jest.isMockFunction(db.$transaction)).toBe(false)
  })
  afterAll(async () => {
    await db.$disconnect()
  })
  it("serializes reassignment, enforces the current collector at direct links, and refuses ambiguous promises", async () => {
    const f = await collectionsFollowupFixture(),
      selection = await readCollectionsFollowup(f.doc1, f.manager)
    expect(selection).toMatchObject({ openAmount: "100.00", canManage: true, followup: null })
    expect(selection.collectors.map((o) => o.id)).toEqual(
      expect.arrayContaining([f.collectorA.actorId, f.collectorB.actorId]),
    )
    expect(selection.responses.find((r) => r.id === f.unbound)?.eligible).toBe(false)
    const sibling = await readCollectionsFollowup({ ...f.doc1, documentId: f.sibling }, f.manager)
    expect(sibling.responses.find((r) => r.id === f.tooLarge)?.eligible).toBe(false)
    const cmd = {
      ...f.doc1,
      ownerId: f.collectorA.actorId,
      responseId: f.promise1,
      nextContactDate: selection.businessDate,
      note: "Call the customer",
      expectedRevision: 0,
      requestId: randomUUID(),
    }
    await expect(saveCollectionsFollowup({ ...cmd, responseId: f.unbound }, f.manager)).rejects.toThrow(
      /statement/i,
    )
    await expect(saveCollectionsFollowup({ ...cmd, documentId: f.sibling }, f.manager)).rejects.toThrow()
    await expect(saveCollectionsFollowup({ ...cmd, ownerId: f.other.actorId }, f.manager)).rejects.toThrow()
    await expect(readCollectionsFollowup(f.doc1, f.collectorA)).rejects.toThrow()
    const duplicate = await Promise.all([
      saveCollectionsFollowup(cmd, f.manager),
      saveCollectionsFollowup(cmd, f.manager),
    ])
    expect(duplicate.map((r) => r.replayed).sort()).toEqual([false, true])
    expect(duplicate[0].id).toBe(duplicate[1].id)
    const enabled = process.env.COLLECTIONS_FOLLOWUP_ENABLED
    process.env.COLLECTIONS_FOLLOWUP_ENABLED = "false"
    try {
      expect(await saveCollectionsFollowup(cmd, f.manager)).toMatchObject({ replayed: true, revision: 1 })
      expect((await readCollectionsFollowup(f.doc1, f.collectorA)).writesPaused).toBe(true)
      await expect(
        saveCollectionsFollowup({ ...cmd, expectedRevision: 1, requestId: randomUUID() }, f.manager),
      ).rejects.toThrow(/paused/i)
    } finally {
      if (enabled === undefined) delete process.env.COLLECTIONS_FOLLOWUP_ENABLED
      else process.env.COLLECTIONS_FOLLOWUP_ENABLED = enabled
    }
    await expect(saveCollectionsFollowup({ ...cmd, note: "Changed request" }, f.manager)).rejects.toThrow(
      /retry/i,
    )
    expect((await listCollectionsFollowups({}, f.collectorA)).rows.map((r) => r.documentId)).toEqual([
      f.doc1.documentId,
    ])
    expect((await listCollectionsFollowups({}, f.collectorB)).rows).toEqual([])
    const task = await readCollectionsFollowup(f.doc1, f.collectorA)
    expect(task.responses.map((r) => r.id)).toEqual([f.promise1])
    const edit = { ...cmd, note: "Spoke to the customer", expectedRevision: 1, requestId: randomUUID() }
    await expect(
      saveCollectionsFollowup({ ...edit, ownerId: f.collectorB.actorId }, f.collectorA),
    ).rejects.toThrow()
    const win = await Promise.allSettled([
      saveCollectionsFollowup(edit, f.collectorA),
      saveCollectionsFollowup({ ...edit, ownerId: f.collectorB.actorId, requestId: randomUUID() }, f.manager),
    ])
    expect(win.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    const summary = await readCollectionsFollowup(f.doc1, f.manager)
    if (summary.followup!.ownerId !== f.collectorB.actorId)
      await saveCollectionsFollowup(
        { ...edit, ownerId: f.collectorB.actorId, requestId: randomUUID(), expectedRevision: 2 },
        f.manager,
      )
    await expect(readCollectionsFollowup(f.doc1, f.collectorA)).rejects.toThrow()
    await expect(saveCollectionsFollowup(edit, f.collectorA)).rejects.toThrow()
    const visible = await readCollectionsFollowup(f.doc1, f.collectorB)
    expect(visible.history.map((x) => x.revision)).toEqual(
      Array.from({ length: visible.followup!.revision }, (_, i) => visible.followup!.revision - i),
    )
    await expect(
      readCollectionsFollowup({ ...f.doc1, customerId: f.doc2.customerId }, f.manager),
    ).rejects.toThrow()
    await expect(
      readCollectionsFollowup(f.doc1, { ...f.manager, organizationId: randomUUID() }),
    ).rejects.toThrow()
    await expect(
      db.$executeRaw`UPDATE collections_followup_revisions SET note='Rewrite original' WHERE "caseId"=${visible.followup!.id}`,
    ).rejects.toThrow()
    await db.session.update({
      where: { id: f.manager.sessionId },
      data: { assuranceVerifiedAt: new Date(Date.now() - 360000) },
    })
    await expect(saveCollectionsFollowup(cmd, f.manager)).rejects.toThrow(/verify/i)
  })
  it("keeps sibling invoices separate, shows dated XAF 60/40 cash and reopens a fully paid promise on independent reversal", async () => {
    const f = await collectionsFollowupFixture(),
      manager = f.manager,
      day = (await listCollectionsFollowups({}, manager)).businessDate
    for (const [doc, owner, responseId] of [
      [f.doc1, f.collectorA, f.promise1],
      [f.doc2, f.collectorB, f.promise2],
    ] as const)
      await saveCollectionsFollowup(
        {
          ...doc,
          ownerId: owner.actorId,
          nextContactDate: day,
          responseId,
          note: "Follow up on agreed cash",
          requestId: randomUUID(),
          expectedRevision: 0,
        },
        manager,
      )
    const related = await collectionsPayment(f, { ...f.doc1, documentId: f.sibling }, 30, new Date())
    let result = await readCollectionsFollowup(f.doc1, f.collectorA)
    expect(result.openAmount).toBe("100.00")
    expect(result.cash).toMatchObject({ byDeadline: "0.00", afterDeadline: "0.00", entryCount: 0 })
    const first = await collectionsPayment(f, f.doc1, 60, new Date())
    expect((await first.replay()).settlementId).toBe(first.result.settlementId)
    result = await readCollectionsFollowup(f.doc1, f.collectorA)
    expect(result.openAmount).toBe("40.00")
    expect(result.cash).toMatchObject({ byDeadline: "60.00", afterDeadline: "0.00", entryCount: 1 })
    expect(result.cash!.entries[0].allocationId).not.toBe(related.result.allocationIds[0])
    const second = await collectionsPayment(f, f.doc2, 100, new Date())
    expect((await readCollectionsFollowup(f.doc2, f.collectorB)).cash).toMatchObject({
      fulfilledOnTime: true,
      byDeadline: "100.00",
      reversed: "0.00",
      entryCount: 1,
    })
    await reverseCollectionsPayment(f, second.result.settlementId, new Date())
    const reopened = await readCollectionsFollowup(f.doc2, f.collectorB)
    expect(reopened.openAmount).toBe("100.00")
    expect(reopened.invoicePaidByCash).toBe(false)
    expect(reopened.cash).toMatchObject({
      fulfilledOnTime: false,
      byDeadline: "0.00",
      reversed: "100.00",
      entries: [{ reversalDate: day }],
    })
    const later = new Date(Date.now() + 86400000)
    // Read on the following tenant business date using a live native session that extends through it.
    await db.session.update({
      where: { id: f.collectorA.sessionId },
      data: { expiresAt: new Date(+later + 3600000) },
    })
    jest.useFakeTimers({
      now: later,
      doNotFake: [
        "hrtime",
        "performance",
        "nextTick",
        "setImmediate",
        "clearImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
      ],
    })
    try {
      await collectionsPayment(f, f.doc1, 40, later)
      result = await readCollectionsFollowup(f.doc1, f.collectorA)
      expect(result.openAmount).toBe("0.00")
      expect(result.invoicePaidByCash).toBe(true)
      expect(result.cash).toMatchObject({
        fulfilledOnTime: false,
        byDeadline: "60.00",
        afterDeadline: "40.00",
        reversed: "0.00",
        entryCount: 2,
      })
      expect(result.cash!.entries.map((r) => r.amount)).toEqual(["40.00", "60.00"])
    } finally {
      jest.useRealTimers()
    }
  })
})
