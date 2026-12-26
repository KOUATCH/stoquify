import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"

jest.mock("@/lib/security/auth-session", () => ({ SESSION_ASSURANCE_LEVEL: { NONE: 0, PASSWORD: 1 } }))
import { db } from "@/prisma/db"
import { createBrowserCredentials } from "@/services/order-to-cash/__tests__/delivery-browser-credential.fixture"
import { verifyInvoiceFixtureDatabase } from "@/tests/e2e/delivery-invoice-origin-fixture"
import { collectionsFollowupFixture, collectionsPayment } from "./collections-followup.fixture"
import { readCollectionsFollowup, saveCollectionsFollowup } from "../collections-followup.service"

const seed = process.env.RUN_M13_PROMISE_REVERSAL_SEED === "1" ? it : it.skip
seed(
  "prepares a paid-on-time promise for independent signed-in reversal",
  async () => {
    await verifyInvoiceFixtureDatabase(db)
    const manifest = path.resolve(process.env.M13_PROMISE_REVERSAL_MANIFEST!)
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
    expect(path.basename(manifest)).toMatch(/^stoquify-collections-reversal-[a-f0-9-]+\.json$/)
    const f = await collectionsFollowupFixture()
    const cashier = await createBrowserCredentials(f.collectorA, [
      "finance.receivables.read",
      "finance.receivables.collect",
    ])
    const reviewer = await createBrowserCredentials(f.manager, [
      "finance.receivables.read",
      "finance.receivables.update",
      "finance.receivables.reverse",
    ])
    const view = await readCollectionsFollowup(f.doc2, f.manager)
    await saveCollectionsFollowup(
      {
        ...f.doc2,
        ownerId: f.collectorA.actorId,
        nextContactDate: view.businessDate,
        responseId: f.promise2,
        note: "Review the full settlement against the second customer’s promise.",
        requestId: randomUUID(),
        expectedRevision: 0,
      },
      f.manager,
    )
    const posted = await collectionsPayment(f, f.doc2, 100, new Date())
    const paid = await readCollectionsFollowup(f.doc2, f.collectorA)
    expect(paid).toMatchObject({
      invoicePaidByCash: true,
      openAmount: "0.00",
      followup: { revision: 1, responseId: f.promise2 },
      cash: {
        fulfilledOnTime: true,
        byDeadline: "100.00",
        afterDeadline: "0.00",
        reversed: "0.00",
        entryCount: 1,
      },
    })
    const settlement = await db.customerSettlement.findUniqueOrThrow({
      where: {
        id: posted.result.settlementId,
        organizationId: f.f.organizationId,
        customerId: f.doc2.customerId,
      },
      select: { id: true, settlementNumber: true, receivedById: true, journalEntryId: true },
    })
    expect(settlement.receivedById).toBe(f.collectorA.actorId)
    expect(f.collectorA.actorId).not.toBe(f.manager.actorId)
    expect(settlement.journalEntryId).toBeTruthy()
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId: f.f.organizationId,
        doc: { ...f.doc2, documentNumber: paid.documentNumber },
        cashier,
        reviewer,
        cashierId: f.collectorA.actorId,
        reviewerId: f.manager.actorId,
        promiseId: f.promise2,
        settlement,
      }),
      { flag: "wx", mode: 0o600 },
    )
  },
  240000,
)
