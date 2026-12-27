import { randomUUID } from "node:crypto";
import { PaymentMethod } from "@prisma/client";
import { db } from "@/prisma/db";
import {
  approvedOrder,
  fixture,
  invoiceDraft,
  receiptCommand,
  today,
} from "@/services/inventory/__tests__/purchase-commercial-basis.fixture";
import { confirmPurchaseReceiving } from "@/services/purchase-order/purchase-receiving-workbench.service";
import {
  hashBusinessPayload,
  markBusinessEventAppliedInTx,
  recordBusinessEventInTx,
} from "@/services/events/business-event.service";
import {
  previewInvoicePreparation,
  confirmInvoicePreparation,
} from "../invoice-preparation.service";
import {
  previewInvoiceApproval,
  confirmInvoiceApproval,
} from "../invoice-approval.service";
import {
  confirmPaymentRequestApproval,
  previewPaymentRequest,
  reviewPaymentRequestApproval,
  submitPaymentRequest,
} from "../payment-request.service";
import {
  PAYMENT_REQUEST_APPROVAL_EVENT,
  PAYMENT_REQUEST_EVENT,
  paymentRequestEventKey,
} from "../payment-request-evidence";
import type { PaymentRequestDraft } from "../payment-request-contracts";

export async function seedPaymentSettlement(
  organizationId: string,
  requestedById: string,
  approvedById: string,
) {
  const accounts = await db.chartOfAccount.createManyAndReturn({
    data: ["BANK", "CASH", "SUSPENSE"].map((mappingKey) => ({
      organizationId,
      code: mappingKey,
      mappingKey,
      nameEn: "Synthetic " + mappingKey,
      type: "ASSET" as const,
      normalBalance: "DEBIT" as const,
      currency: "XAF",
    })),
  });
  await db.journal.createMany({
    data: [
      {
        organizationId,
        code: "TR_BANK",
        nameEn: "Bank",
        type: "BANK",
        isDefault: true,
      },
      {
        organizationId,
        code: "TR_CASH",
        nameEn: "Cash",
        type: "CASH",
        isDefault: true,
      },
    ],
  });
  await db.postingRule.create({
    data: {
      organizationId,
      code: "SUPPLIER_PAYMENT",
      nameEn: "Supplier payments",
      sourceType: "SUPPLIER_PAYMENT",
      postingPurpose: "SUPPLIER_PAYMENT",
      lines: {
        create: [
          {
            organizationId,
            lineNumber: 1,
            side: "DEBIT",
            mappingKey: "ACCOUNTS_PAYABLE",
            amountSource: "SOURCE_AMOUNT",
          },
          {
            organizationId,
            lineNumber: 2,
            side: "CREDIT",
            mappingKey: "BANK",
            amountSource: "SOURCE_AMOUNT",
            condition: { paymentMethod: "BANK_TRANSFER" },
          },
          {
            organizationId,
            lineNumber: 3,
            side: "CREDIT",
            mappingKey: "CASH",
            amountSource: "SOURCE_AMOUNT",
            condition: { paymentMethod: "CASH" },
          },
        ],
      },
    },
  });
  const ledger = accounts.find((a) => a.mappingKey === "BANK")!,
    suspense = accounts.find((a) => a.mappingKey === "SUSPENSE")!;
  const rail = await db.paymentRail.create({
    data: {
      organizationId,
      code: "TR_BANK",
      name: "Synthetic bank rail",
      type: "BANK_TRANSFER",
      currencyCode: "XAF",
    },
  });
  const provider = await db.providerAccount.create({
    data: {
      organizationId,
      paymentRailId: rail.id,
      providerCode: "TR_BANK",
      displayName: "Synthetic bank evidence provider",
      status: "ACTIVE",
      currencyCode: "XAF",
      externalAccountHash: randomUUID(),
      settlementLedgerAccountId: ledger.id,
      suspenseLedgerAccountId: suspense.id,
    },
  });
  const settlement = await db.settlementAccount.create({
    data: {
      organizationId,
      providerAccountId: provider.id,
      ledgerAccountId: ledger.id,
      approvalStatus: "APPROVED",
      requestedById: requestedById,
      approvedById: approvedById,
      approvedAt: new Date(),
      effectiveFrom: new Date(Date.now() - 86400000),
    },
  });
  return { ledger, rail, provider, settlement };
}

export async function supplierPaymentEligibilityFixture() {
  const f = await fixture();
  const { organizationId } = f;
  async function actor(name: string, permissions: string[]) {
    const role = await db.role.create({
      data: {
        organizationId,
        code: randomUUID(),
        nameEn: name,
        permissions: ["dashboard.read", ...permissions],
      },
    });
    const user = await db.user.create({
      data: {
        organizationId,
        firstName: name,
        lastName: "TreasuryFixture",
        email: randomUUID() + "@example.invalid",
        isActive: true,
        isVerified: true,
        emailVerified: true,
        mfaBackupCodes: [],
        roles: { connect: { id: role.id } },
      },
    });
    const session = await db.session.create({
      data: {
        userId: user.id,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
        assuranceOrganizationId: organizationId,
        assuranceVerifiedAt: new Date(),
        assuranceMethod: "password",
        assuranceLevel: 1,
      },
    });
    return {
      organizationId,
      actorId: user.id,
      sessionId: session.id,
      sessionToken: session.token,
    };
  }
  const base = ["purchasing.ap.invoice.view", "purchases.suppliers.read"];
  const requester = await actor("Requester", [
    ...base,
    "purchasing.ap.payment.request",
  ]);
  const approver = await actor("Approver", [
    ...base,
    "purchasing.ap.payment.approve",
  ]);
  const binder = await actor("Route reviewer", [
    ...base,
    "purchasing.ap.payment.approve",
    "purchasing.ap.payment.release",
  ]);
  const recorder = await actor("Recorder", [
    ...base,
    "purchasing.ap.payment.release",
  ]);
  const reconciler = await actor("Reconciler", [
    "accounting.journal.read",
    "payments.reconciliation.read",
    "payments.reconciliation.exception.resolve",
  ]);
  const denied = await actor("Observer", base);
  const bank = await db.supplierBankAccount.create({
    data: {
      organizationId,
      supplierId: f.supplierId,
      status: "APPROVED",
      isPrimary: true,
      bankName: "Synthetic supplier bank",
      accountName: "Synthetic destination",
      accountNumberMasked: "****9051",
      requestedById: requester.actorId,
      approvedById: approver.actorId,
      approvedAt: new Date(),
    },
  });
  const { ledger, rail, provider, settlement } = await seedPaymentSettlement(
    organizationId, requester.actorId, approver.actorId,
  );
  await db.role.updateMany({
    where: { organizationId, code: "PURCHASE_FIXTURE" },
    data: {
      permissions: {
        push: [
          "purchasing.ap.invoice.prepare",
          "purchasing.ap.invoice.approve",
        ],
      },
    },
  });
  const order = await approvedOrder(f),
    receipt = await confirmPurchaseReceiving(
      await receiptCommand(f, order, 4),
      f.reviewer,
    );
  const line = await db.goodsReceiptLine.findFirstOrThrow({
    where: { goodsReceiptId: receipt.goodsReceiptId },
  });
  const draft = invoiceDraft(f, [line]),
    review = await previewInvoicePreparation(draft, f.buyer);
  const prepared = await confirmInvoicePreparation(
    { draft, expectedRevision: review.revision, idempotencyKey: randomUUID() },
    f.buyer,
  );
  const approval = await previewInvoiceApproval(
    { invoiceId: prepared.invoiceId },
    f.reviewer,
  );
  const posted = await confirmInvoiceApproval(
    {
      invoiceId: prepared.invoiceId,
      expectedRevision: approval.revision,
      idempotencyKey: randomUUID(),
    },
    f.reviewer,
  );
  if (posted.ledgerStatus !== "POSTED")
    throw new Error("The synthetic invoice must post before payment.");
  return {
    ...f,
    requester,
    approver,
    binder,
    recorder,
    reconciler,
    denied,
    bankAccountId: bank.id,
    invoiceId: prepared.invoiceId,
    settlementAccountId: settlement.id,
    providerAccountId: provider.id,
    railId: rail.id,
    ledgerAccountId: ledger.id,
  };
}

type Fixture = Awaited<ReturnType<typeof supplierPaymentEligibilityFixture>>;
export function paymentDraft(
  f: Fixture,
  method: PaymentMethod,
  amount = "10.00",
): PaymentRequestDraft {
  return {
    supplierId: f.supplierId,
    bankAccountId: f.bankAccountId,
    method,
    paymentDate: today(),
    documentReference: "https://example.invalid/payment-instructions",
    documentSha256: "b".repeat(64),
    allocations: [{ supplierInvoiceId: f.invoiceId, amount }],
  };
}

export async function approveFixturePayment(
  f: Fixture,
  method: "CASH" | "BANK_TRANSFER",
  amount = "10.00",
) {
  const draft = paymentDraft(f, method, amount);
  const preview = await previewPaymentRequest(draft, f.requester);
  const submitted = await submitPaymentRequest(
    { draft, expectedRevision: preview.revision, idempotencyKey: randomUUID() },
    f.requester,
  );
  const review = await reviewPaymentRequestApproval(
    submitted.paymentRequestId,
    f.approver,
  );
  await confirmPaymentRequestApproval(
    {
      paymentRequestId: submitted.paymentRequestId,
      expectedRevision: review.revision,
      idempotencyKey: randomUUID(),
    },
    f.approver,
  );
  return submitted.paymentRequestId;
}

// Model the retained event format produced before method eligibility existed.
export async function historicalPayment(
  f: Fixture,
  method: PaymentMethod,
  status: "DRAFT" | "APPROVED" | "POSTED",
) {
  const draft = paymentDraft(f, method, "1.00"),
    id = randomUUID(),
    at = new Date(Date.now() - 60000),
    requestedAt = new Date(at.getTime() - 60000),
    recordedAt = new Date(at.getTime() + 30000),
    key = paymentRequestEventKey(randomUUID());
  const approved = status !== "DRAFT",
    posted = status === "POSTED",
    documentHash = "sha256:" + draft.documentSha256;
  const revision = hashBusinessPayload({ draft, fixture: "historical" }),
    requestHash = hashBusinessPayload({
      draft,
      expectedRevision: revision,
      requesterId: f.requester.actorId,
    });
  const payload = {
    version: 1,
    paymentRequestId: id,
    organizationId: f.organizationId,
    requesterId: f.requester.actorId,
    draft,
    total: "1.00",
    currency: "XAF",
    reviewedRevision: revision,
    requestHash,
    requestedAt: requestedAt.toISOString(),
  };
  await db.$transaction(async (tx) => {
    await tx.supplierPayment.create({
      data: {
        id,
        organizationId: f.organizationId,
        supplierId: f.supplierId,
        bankAccountId: f.bankAccountId,
        paymentNumber: "LEGACY-" + id,
        createdAt: requestedAt,
        status,
        method,
        amount: 1,
        currency: "XAF",
        paymentDate: new Date(draft.paymentDate + "T00:00:00Z"),
        requestedById: f.requester.actorId,
        idempotencyKey: key,
        documentHash,
        evidenceHash: "sha256:" + hashBusinessPayload(payload),
        metadata: { requestVersion: 1, requestHash },
        ...(approved
          ? { approvedAt: at, approvedById: f.approver.actorId }
          : {}),
        ...(posted
          ? { releasedAt: recordedAt, releasedById: f.recorder.actorId }
          : {}),
        allocations: {
          create: {
            organizationId: f.organizationId,
            supplierInvoiceId: f.invoiceId,
            amount: 1,
          },
        },
      },
    });
    const requested = await recordBusinessEventInTx(tx, {
      organizationId: f.organizationId,
      eventType: PAYMENT_REQUEST_EVENT,
      eventSource: "INTERNAL",
      idempotencyKey: key,
      actorId: f.requester.actorId,
      occurredAt: requestedAt,
      sourceType: "SUPPLIER_PAYMENT",
      sourceId: id,
      documentHash,
      payload,
    });
    await markBusinessEventAppliedInTx(
      tx,
      f.organizationId,
      requested.event.id,
    );
    if (approved) {
      const decision = await recordBusinessEventInTx(tx, {
        organizationId: f.organizationId,
        eventType: PAYMENT_REQUEST_APPROVAL_EVENT,
        eventSource: "INTERNAL",
        idempotencyKey: "legacy-approval:" + id,
        actorId: f.approver.actorId,
        occurredAt: at,
        sourceType: "SUPPLIER_PAYMENT",
        sourceId: id,
        documentHash,
        payload: {
          version: 1,
          paymentRequestId: id,
          requestEventId: requested.event.id,
          requestHash: requested.event.payloadHash,
          approverId: f.approver.actorId,
          approvedAt: at.toISOString(),
          idempotencyKey: randomUUID(),
          reviewedRevision: revision,
        },
      });
      await markBusinessEventAppliedInTx(
        tx,
        f.organizationId,
        decision.event.id,
      );
    }
    if (posted) {
      const organizationId = f.organizationId;
      const period = await tx.accountingPeriod.findFirstOrThrow({
        where: { organizationId, status: "OPEN" },
      });
      const journal = await tx.journal.findFirstOrThrow({
        where: { organizationId, type: "BANK", isDefault: true },
      });
      const payable = await tx.chartOfAccount.findFirstOrThrow({
        where: { organizationId, mappingKey: "ACCOUNTS_PAYABLE" },
      });
      const batch = await tx.ledgerPostingBatch.create({
        data: {
          organizationId,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: id,
          postingPurpose: "SUPPLIER_PAYMENT",
          idempotencyKey: "retained-cheque:" + id,
          periodId: period.id,
          status: "POSTED",
          postedAt: recordedAt,
        },
      });
      await tx.journalEntry.create({
        data: {
          organizationId,
          journalId: journal.id,
          periodId: period.id,
          postingBatchId: batch.id,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: id,
          postingPurpose: "SUPPLIER_PAYMENT",
          status: "POSTED",
          postedAt: recordedAt,
          postedById: f.recorder.actorId,
          entryNumber: "LEGACY-" + id,
          entryDate: recordedAt,
          currency: "XAF",
          lines: {
            create: [
              {
                organizationId,
                accountId: payable.id,
                lineNumber: 1,
                debit: 1,
                credit: 0,
                baseDebit: 1,
                baseCredit: 0,
                currency: "XAF",
              },
              {
                organizationId,
                accountId: f.ledgerAccountId,
                lineNumber: 2,
                debit: 0,
                credit: 1,
                baseDebit: 0,
                baseCredit: 1,
                currency: "XAF",
              },
            ],
          },
        },
      });
      await tx.supplierPayment.update({
        where: { id },
        data: { ledgerPostingBatchId: batch.id },
      });
      await tx.paymentTransaction.create({
        data: {
          organizationId,
          direction: "OUTBOUND",
          state: "PENDING",
          amount: 1,
          currencyCode: "XAF",
          ledgerPostingBatchId: batch.id,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: id,
        },
      });
      await tx.supplierInvoice.update({
        where: { id: f.invoiceId },
        data: { amountPaid: { increment: 1 }, status: "PAYMENT_PENDING" },
      });
      await tx.supplier.update({
        where: { id: f.supplierId },
        data: { currentBalance: { decrement: 1 } },
      });
    }
  });
  return id;
}

export async function supplierPaymentEligibilityBrowserFixture() {
  const f = await supplierPaymentEligibilityFixture();
  const approvedBankPaymentId = await approveFixturePayment(f, "BANK_TRANSFER");
  const legacyPaymentId = await historicalPayment(f, "CHEQUE", "POSTED");
  const legacyBankPaymentId = await historicalPayment(
    f,
    "BANK_TRANSFER",
    "APPROVED",
  );
  const legacy = await db.paymentException.create({
    data: {
      organizationId: f.organizationId,
      sourceType: "SUPPLIER_PAYMENT",
      sourceId: legacyPaymentId,
      type: "MANUAL_REVIEW_REQUIRED",
      ownerId: f.reconciler.actorId,
    },
  });
  return {
    ...f,
    approvedBankPaymentId,
    legacyBankPaymentId,
    legacyPaymentId,
    legacyExceptionId: legacy.id,
  };
}
