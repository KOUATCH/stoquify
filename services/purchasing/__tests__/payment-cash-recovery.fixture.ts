import { randomUUID } from "node:crypto"
import { db } from "@/prisma/db"
import { confirmPaymentRelease, previewPaymentRelease } from "../payment-release.service"
import {
  approveFixturePayment,
  type supplierPaymentEligibilityFixture,
} from "./payment-method-eligibility.fixture"

export async function recordedCashAwaitingPosting(
  f: Awaited<ReturnType<typeof supplierPaymentEligibilityFixture>>,
) {
  const journal = await db.journal.findFirstOrThrow({
    where: {
      organizationId: f.organizationId,
      type: "CASH",
      code: "TR_CASH",
      isDefault: true,
      isActive: true,
    },
  })
  await db.journal.update({
    where: { id: journal.id, organizationId: f.organizationId },
    data: { isActive: false },
  })
  const id = await approveFixturePayment(f, "CASH", "2.00")
  const draft = {
    paymentRequestId: id,
    executionReference: "CASH-" + randomUUID(),
    executedAt: new Date().toISOString(),
    evidenceUri: "https://example.invalid/cash/execution",
    evidenceSha256: "c".repeat(64),
  }
  const preview = await previewPaymentRelease(draft, f.recorder)
  const result = await confirmPaymentRelease(
    { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() },
    f.recorder,
  )
  if (result.ledgerStatus !== "FAILED")
    throw new Error("The disabled fixture cash journal did not produce a failed posting batch")
  return { id, paymentNumber: result.paymentNumber, journalId: journal.id }
}
