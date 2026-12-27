import { recordedCashAwaitingPosting } from "./payment-cash-recovery.fixture";
import { confirmPaymentPostingRecovery, loadPaymentPostingRecoverySources, previewPaymentPostingRecovery } from "../payment-posting-recovery.service";
import {
  decidePaymentReconciliation, loadPaymentReconciliationEvidenceChoices,
  previewPaymentReconciliation, proposePaymentReconciliation, reviewPaymentReconciliation,
} from "../payment-reconciliation-service";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { PaymentMethod, Prisma } from "@prisma/client";
import { db } from "@/prisma/db";
import { loadPaymentRequestSources } from "../payment-request-read.service";
import { loadPaymentReconciliationSources } from "../payment-reconciliation-service";
import {
  previewPaymentRelease,
  confirmPaymentRelease,
} from "../payment-release.service";
import {
  confirmPaymentRequestApproval,
  reviewPaymentRequestApproval,
  submitPaymentRequest,
} from "../payment-request.service";
import {
  approveFixturePayment,
  historicalPayment,
  paymentDraft,
  supplierPaymentEligibilityFixture,
} from "./payment-method-eligibility.fixture";

type Fixture = Awaited<ReturnType<typeof supplierPaymentEligibilityFixture>>;
const all = Object.values(PaymentMethod);
const unsupported = all.filter((m) => m !== "CASH" && m !== "BANK_TRANSFER");
const staleRevision = "0".repeat(64);
const execution = (paymentRequestId: string) => ({
  paymentRequestId,
  executionReference: "EXEC-" + randomUUID(),
  executedAt: new Date().toISOString(),
  evidenceUri: "https://example.invalid/treasury/execution",
  evidenceSha256: "c".repeat(64),
});

async function finances(f: Fixture) {
  const where = { organizationId: f.organizationId };
  const invoice = await db.supplierInvoice.findUniqueOrThrow({
    where: { id: f.invoiceId },
  });
  const supplier = await db.supplier.findUniqueOrThrow({
    where: { id: f.supplierId },
  });
  return {
    paid: invoice.amountPaid.toFixed(2),
    supplierBalance: supplier.currentBalance.toFixed(2),
    invoiceStatus: invoice.status,
    transactions: await db.paymentTransaction.count({
      where: { ...where, sourceType: "SUPPLIER_PAYMENT" },
    }),
    journals: await db.journalEntry.count({
      where: { ...where, sourceType: "SUPPLIER_PAYMENT" },
    }),
    batches: await db.ledgerPostingBatch.count({
      where: { ...where, sourceType: "SUPPLIER_PAYMENT" },
    }),
  };
}
// Wait for the application's SERIALIZABLE transaction to hold a snapshot, then
// commit a concurrent update to the authenticated session it is waiting to lock.
async function conflictEveryRecordingAttempt<T>(
  sessionId: string,
  record: () => Promise<T>,
) {
  const clients = Array.from(
    { length: 3 },
    () => new Client({ connectionString: process.env.DATABASE_URL }),
  );
  const [first, second, observer] = clients;
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const pids = await Promise.all(
      clients.map(
        async (client) =>
          (
            await client.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            )
          ).rows[0].pid,
      ),
    );
    const writeSession = (client: Client) =>
      client.query(
        'UPDATE sessions SET "expiresAt" = "expiresAt" WHERE id = $1',
        [sessionId],
      );
    async function waitForBlocked(attempt: number, holderPid: number, target?: number) {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const { rows } = await observer.query<{ waiting: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM pg_stat_activity a WHERE a.datname=current_database() AND (($3::int IS NULL AND a.pid <> ALL($2::int[]) AND $1=ANY(pg_blocking_pids(a.pid))) OR (a.pid=$3 AND cardinality(pg_blocking_pids(a.pid)) > 0))) AS waiting",
          [holderPid, pids, target ?? null],
        );
        if (rows[0].waiting) return;
        await delay(20);
      }
      throw new Error(
        "PostgreSQL did not observe the "+(target ? "queued updater" : "application session")+" on attempt "+(attempt+1)+".",
      );
    }
    await first.query("BEGIN");
    expect((await writeSession(first)).rowCount).toBe(1);
    const outcome = record().then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      const index = attempt % 2,
        next = 1 - index;
      await waitForBlocked(attempt,pids[index]);
      if (attempt < 2) {
        await clients[next].query("BEGIN");
        const queued = writeSession(clients[next]);
        // Keep the next updater ahead of the application's next transaction.
        await waitForBlocked(attempt,pids[index], pids[next]);
        await clients[index].query("COMMIT");
        expect((await queued).rowCount).toBe(1);
      } else {
        await clients[index].query("COMMIT");
      }
    }
    const result = await outcome;
    if (!result.ok) throw result.error;
    return result.value;
  } finally {
    await Promise.allSettled([
      first.query("ROLLBACK"),
      second.query("ROLLBACK"),
    ]);
    await Promise.allSettled(clients.map((client) => client.end()));
  }
}

const suite =
  process.env.RUN_SUPPLIER_PAYMENT_ELIGIBILITY_POSTGRES === "1"
    ? describe
    : describe.skip;
suite("supplier-payment method eligibility on isolated PostgreSQL", () => {
  jest.setTimeout(240000);
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!),
      name = process.env.PAYMENT_ELIGIBILITY_TEST_DATABASE;
    expect(process.env.NODE_ENV).toBe("test");
    expect(name).toMatch(/^stoquify_treasury_test_m05_[a-z0-9_]+$/);
    expect([
      url.hostname,
      url.port,
      url.pathname,
      url.searchParams.get("schema") ?? "public",
    ]).toEqual([
      "127.0.0.1",
      process.env.PAYMENT_ELIGIBILITY_TEST_PORT,
      "/" + name,
      "public",
    ]);
    const [row] = await db.$queryRaw<
      { db: string; port: number; schema: string }[]
    >`SELECT current_database() AS db,inet_server_port() AS port,current_schema() AS schema`;
    expect(row).toEqual({ db: name, port: Number(url.port), schema: "public" });
    expect(jest.isMockFunction(db.$transaction)).toBe(false);
  });
  afterAll(() => db.$disconnect());
  it("finds the only bank debit beyond fifty candidates and blocks a second match before approval", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const paymentId = await approveFixturePayment(f, "BANK_TRANSFER");
    const release = execution(paymentId);
    const authorization = await previewPaymentRelease(release, f.recorder);
    await confirmPaymentRelease({ draft: release, expectedRevision: authorization.revision, idempotencyKey: randomUUID() }, f.recorder);
    const payment = await db.supplierPayment.findUniqueOrThrow({ where: { id: paymentId } });
    const before = await finances(f);
    const wrongDate = new Date(payment.paymentDate.getTime() - 86_400_000);
    const prefix = randomUUID();
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const file = await db.statementFile.create({
      data: { organizationId: f.organizationId, providerAccountId: f.providerAccountId, sourceType: "TEST_IMPORT",
        fileName: "treasury-debits.csv", fileHash: digest(prefix), periodStart: wrongDate,
        periodEnd: new Date(payment.paymentDate.getTime() + 86_400_000), status: "IMPORTED" },
    });
    const line = (index: number, occurredAt: Date) => ({
      id: prefix + "-" + String(index).padStart(3,"0"), organizationId: f.organizationId,
      statementFileId: file.id, providerAccountId: f.providerAccountId, lineNumber: index + 1,
      fingerprint: digest(prefix + "/" + index), rawLineHash: digest([prefix,index,occurredAt.toISOString()].join(",")), direction: "DEBIT" as const,
      amount: payment.amount, currencyCode: payment.currency, providerReference: release.executionReference, occurredAt,
    });
    const eligible = line(50, payment.paymentDate);
    await db.statementLine.createMany({ data: [...Array.from({ length: 50 }, (_, i) => line(i, wrongDate)), eligible] });
    const choices = () => loadPaymentReconciliationEvidenceChoices(paymentId, f.reconciler);
    expect(await choices()).toMatchObject({ ambiguous: false, truncated: false, rows: [{ statementLineId: eligible.id }] });
    const draft = { paymentRequestId: paymentId, evidence: { kind: "BANK_STATEMENT" as const, statementLineId: eligible.id } };
    const reviewed = await previewPaymentReconciliation(draft, f.reconciler);
    const proposal = await proposePaymentReconciliation({ draft, expectedRevision: reviewed.revision, idempotencyKey: randomUUID() }, f.reconciler);
    expect(proposal.status).toBe("PROPOSED");
    await db.role.updateMany({ where: { organizationId: f.organizationId, users: { some: { id: f.denied.actorId } } },
      data: { permissions: { push: ["accounting.journal.read", "payments.reconciliation.read", "payments.reconciliation.exception.resolve", "payments.reconciliation.sign"] } } });
    const ready = await reviewPaymentReconciliation(paymentId, f.denied);
    expect(ready.canDecide).toBe(true);
    await db.statementLine.create({ data: line(51, payment.paymentDate) });
    expect(await choices()).toMatchObject({ ambiguous: true, truncated: false, rows: [] });
    await expect(decidePaymentReconciliation({ paymentRequestId: paymentId, proposalId: proposal.receiptId!, decision: "APPROVE",
      reason: "Review the imported debit against the original payment", expectedRevision: ready.revision, idempotencyKey: randomUUID() }, f.denied)).rejects.toThrow();
    expect((await reviewPaymentReconciliation(paymentId, f.denied)).status).toBe("PROPOSED");
    expect(await db.matchRecord.count({ where: { organizationId: f.organizationId, statementLineId: eligible.id } })).toBe(0);
    expect(await finances(f)).toEqual(before);
  });
  it("keeps recorded cash with a missing journal in posting recovery until one original cash journal is posted", async () => {
    const f = await supplierPaymentEligibilityFixture()
    const before = await finances(f)
    const cash = await recordedCashAwaitingPosting(f)
    const during = await finances(f)
    expect(Number(during.paid)-Number(before.paid)).toBe(2)
    expect(during.transactions-before.transactions).toBe(1)
    expect(during.journals).toBe(before.journals)
    const recovery = () => loadPaymentPostingRecoverySources({search:cash.paymentNumber},f.binder)
    const reconciliation = () => loadPaymentReconciliationSources({search:cash.paymentNumber},f.reconciler)
    expect((await recovery()).rows).toEqual([expect.objectContaining({id:cash.id,batchStatus:"FAILED",hasRecoveryRecord:false})])
    const {rows} = await reconciliation()
    expect(rows).toEqual([])
    await expect(loadPaymentReconciliationEvidenceChoices(cash.id,f.reconciler)).rejects.toMatchObject({code:"REVIEW_REQUIRED"})
    const draft = {paymentRequestId:cash.id}, held = await previewPaymentPostingRecovery(draft,f.binder)
    expect(held.blockers).toContain("JOURNAL_UNAVAILABLE")
    await expect(confirmPaymentPostingRecovery({...draft,expectedRevision:held.revision,idempotencyKey:randomUUID()},f.binder)).rejects.toMatchObject({code:"BUSINESS_RULE_VIOLATION"})
    await db.journal.update({where:{id:cash.journalId,organizationId:f.organizationId},data:{isActive:true}})
    const review=await previewPaymentPostingRecovery(draft,f.binder)
    expect(review.blockers).toEqual([])
    const cmd={...draft,expectedRevision:review.revision,idempotencyKey:randomUUID()}
    const posted=await confirmPaymentPostingRecovery(cmd,f.binder)
    expect(posted).toMatchObject({ledgerStatus:"POSTED",reconciliationStatus:"AWAITING_CASH_VOUCHER"})
    expect(await confirmPaymentPostingRecovery(cmd,f.binder)).toMatchObject({replayed:true,journalEntryId:posted.journalEntryId})
    expect((await recovery()).rows).toEqual([expect.objectContaining({id:cash.id,batchStatus:"POSTED",hasRecoveryRecord:true})])
    expect((await reconciliation()).rows).toEqual([expect.objectContaining({id:cash.id,method:"CASH",status:"AWAITING_EVIDENCE"})])
    const after=await finances(f)
    expect(after.paid).toBe(during.paid)
    expect(after.transactions).toBe(during.transactions)
    expect(after.journals-during.journals).toBe(1)
    expect(await db.matchRecord.count({where:{organizationId:f.organizationId}})).toBe(0)
    expect(await db.paymentException.findFirstOrThrow({where:{organizationId:f.organizationId,sourceId:cash.id,status:"OPEN"}})).toMatchObject({type:"MANUAL_REVIEW_REQUIRED"})
  });

  it("rejects all six unsupported methods at real submission, approval and execution recording, preserving AP and the original records", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const list = await loadPaymentRequestSources(
      { supplierId: f.supplierId },
      f.requester,
    );
    expect(list.eligibilityCurrency).toBe("XAF");
    expect(list.methodEligibility.map((d) => d.method).sort()).toEqual(
      [...all].sort(),
    );
    expect(
      list.methodEligibility
        .filter((d) => d.eligible)
        .map((d) => [d.method, d.proof])
        .sort(),
    ).toEqual([
      ["BANK_TRANSFER", "BANK_STATEMENT"],
      ["CASH", "CASH_VOUCHER"],
    ]);
    expect(unsupported).toHaveLength(6);
    const previous = await finances(f);
    for (const method of unsupported) {
      expect(
        list.methodEligibility.find((d) => d.method === method),
      ).toMatchObject({
        eligible: false,
        reasonCode: "UNSUPPORTED_METHOD",
        nextActionCode: "TREASURY_REVIEW",
      });
      const count = await db.supplierPayment.count({
        where: { organizationId: f.organizationId, method },
      });
      await expect(
        submitPaymentRequest(
          {
            draft: paymentDraft(f, method),
            expectedRevision: staleRevision,
            idempotencyKey: randomUUID(),
          },
          f.requester,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD" });
      expect(
        await db.supplierPayment.count({
          where: { organizationId: f.organizationId, method },
        }),
      ).toBe(count);
      const draft = await historicalPayment(f, method, "DRAFT");
      await expect(
        confirmPaymentRequestApproval(
          {
            paymentRequestId: draft,
            expectedRevision: staleRevision,
            idempotencyKey: randomUUID(),
          },
          f.approver,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD" });
      const approved = await historicalPayment(f, method, "APPROVED");
      await expect(
        confirmPaymentRelease(
          {
            draft: execution(approved),
            expectedRevision: staleRevision,
            idempotencyKey: randomUUID(),
          },
          f.recorder,
        ),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_METHOD" });
      expect(
        await db.supplierPayment.findUniqueOrThrow({ where: { id: draft } }),
      ).toMatchObject({ method, status: "DRAFT", approvedAt: null });
      expect(
        await db.supplierPayment.findUniqueOrThrow({ where: { id: approved } }),
      ).toMatchObject({
        method,
        status: "APPROVED",
        releasedAt: null,
        ledgerPostingBatchId: null,
      });
      expect(await finances(f)).toEqual(previous);
    }
  });
  it("requests, independently approves and records both supported methods, with one allocation, payment transaction and balanced original-currency journal after concurrent retries", async () => {
    const f = await supplierPaymentEligibilityFixture();
    for (const method of ["CASH", "BANK_TRANSFER"] as const) {
      const id = await approveFixturePayment(f, method);
      const draft = execution(id);
      const review = await previewPaymentRelease(draft, f.recorder);
      const cmd = {
        draft,
        expectedRevision: review.revision,
        idempotencyKey: randomUUID(),
      };
      const [one, two] = await Promise.all([
        confirmPaymentRelease(cmd, f.recorder),
        confirmPaymentRelease(cmd, f.recorder),
      ]);
      expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
      expect(one.ledgerStatus).toBe("POSTED");
      expect(two.executionEventId).toBe(one.executionEventId);
      expect((await confirmPaymentRelease(cmd, f.recorder)).replayed).toBe(
        true,
      );
      await expect(
        confirmPaymentRelease(
          {
            ...cmd,
            draft: { ...draft, executionReference: "ALTERED-" + randomUUID() },
          },
          f.recorder,
        ),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      const payment = await db.supplierPayment.findUniqueOrThrow({
        where: { id },
        include: { allocations: true },
      });
      expect(payment).toMatchObject({
        method,
        requestedById: f.requester.actorId,
        approvedById: f.approver.actorId,
        releasedById: f.recorder.actorId,
      });
      expect(payment.allocations).toHaveLength(1);
      const journals = await db.journalEntry.findMany({
        where: {
          organizationId: f.organizationId,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: id,
        },
        include: { lines: { include: { account: true } } },
      });
      expect(journals).toHaveLength(1);
      expect(journals[0]).toMatchObject({ status: "POSTED", currency: "XAF" });
      expect(
        journals[0].lines
          .map((l) => [
            l.account.mappingKey,
            l.debit.toFixed(2),
            l.credit.toFixed(2),
          ])
          .sort(),
      ).toEqual(
        [
          ["ACCOUNTS_PAYABLE", "10.00", "0.00"],
          [method === "CASH" ? "CASH" : "BANK", "0.00", "10.00"],
        ].sort(),
      );
      expect(
        await db.paymentTransaction.count({
          where: {
            organizationId: f.organizationId,
            sourceType: "SUPPLIER_PAYMENT",
            sourceId: id,
            direction: "OUTBOUND",
          },
        }),
      ).toBe(1);
      const events = await db.businessEvent.findMany({
        where: {
          organizationId: f.organizationId,
          sourceType: "SUPPLIER_PAYMENT",
          sourceId: id,
          eventType: {
            in: [
              "supplier.payment.requested",
              "supplier.payment.request_approved",
            ],
          },
        },
      });
      expect(events).toHaveLength(2);
      for (const event of events)
        expect((event.payload as Prisma.JsonObject).settlementRoute).toEqual(
          method === "CASH"
            ? null
            : {
                railId: f.railId,
                providerAccountId: f.providerAccountId,
                ledgerAccountId: f.ledgerAccountId,
                settlementAccountId: f.settlementAccountId,
              },
        );
    }
    expect(await finances(f)).toMatchObject({
      paid: "20.00",
      transactions: 2,
      journals: 2,
      batches: 2,
    });
  });
  it("blocks an ambiguous, revoked or differently identified bank route after approval while preserving AP and enabling a retry on the original route", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const id = await approveFixturePayment(f, "BANK_TRANSFER");
    const draft = execution(id),
      review = await previewPaymentRelease(draft, f.recorder),
      cmd = {
        draft,
        expectedRevision: review.revision,
        idempotencyKey: randomUUID(),
      };
    const before = await finances(f);
    const replacement = await db.settlementAccount.create({
      data: {
        organizationId: f.organizationId,
        providerAccountId: f.providerAccountId,
        ledgerAccountId: f.ledgerAccountId,
        approvalStatus: "APPROVED",
        approvedAt: new Date(),
        requestedById: f.requester.actorId,
        approvedById: f.approver.actorId,
        effectiveFrom: new Date(Date.now() - 86400000),
      },
    });
    await expect(confirmPaymentRelease(cmd, f.recorder)).rejects.toMatchObject({
      code: "BANK_SETTLEMENT_AMBIGUOUS",
    });
    await db.settlementAccount.update({
      where: { id: f.settlementAccountId },
      data: { approvalStatus: "RETIRED" },
    });
    await expect(confirmPaymentRelease(cmd, f.recorder)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await db.settlementAccount.update({
      where: { id: replacement.id },
      data: { approvalStatus: "RETIRED" },
    });
    await expect(confirmPaymentRelease(cmd, f.recorder)).rejects.toMatchObject({
      code: "BANK_SETTLEMENT_UNAVAILABLE",
    });
    expect(await finances(f)).toEqual(before);
    expect(
      await db.supplierPayment.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({
      status: "APPROVED",
      ledgerPostingBatchId: null,
      releasedAt: null,
    });
    await db.settlementAccount.update({
      where: { id: f.settlementAccountId },
      data: { approvalStatus: "APPROVED" },
    });
    expect((await confirmPaymentRelease(cmd, f.recorder)).ledgerStatus).toBe(
      "POSTED",
    );
  });
  it("shows a historical unsupported recorded payment only to its tenant's reconciliation reader, retains the original history and resolves a named accountable owner", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const id = await historicalPayment(f, "CHEQUE", "POSTED");
    const retained = () =>
      db.supplierPayment.findUniqueOrThrow({
        where: { id },
        include: { allocations: true },
      });
    const original = await retained();
    expect(original.ledgerPostingBatchId).toEqual(expect.any(String));
    const before = await finances(f);
    const record = await db.paymentException.create({
      data: {
        organizationId: f.organizationId,
        sourceType: "SUPPLIER_PAYMENT",
        sourceId: id,
        type: "MANUAL_REVIEW_REQUIRED",
        ownerId: f.reconciler.actorId,
      },
    });
    const queue = await loadPaymentReconciliationSources(
      { search: original.paymentNumber },
      f.reconciler,
    );
    expect(queue.exceptions.rows).toHaveLength(1);
    expect(queue.exceptions.rows[0]).toMatchObject({
      id,
      method: "CHEQUE",
      status: "POSTED",
      exceptionId: record.id,
      owner: { id: f.reconciler.actorId, name: "Reconciler TreasuryFixture" },
      reasonCode: "UNSUPPORTED_METHOD",
      nextActionCode: "TREASURY_REVIEW",
      history: {
        createdAt: original.createdAt.toISOString(),
        approvedAt: original.approvedAt!.toISOString(),
        recordedAt: original.releasedAt!.toISOString(),
        requestedById: f.requester.actorId,
        approvedById: f.approver.actorId,
        recordedById: f.recorder.actorId,
      },
    });
    await expect(
      loadPaymentReconciliationSources(
        { search: original.paymentNumber },
        f.denied,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const another = await supplierPaymentEligibilityFixture();
    expect(
      (
        await loadPaymentReconciliationSources(
          { search: original.paymentNumber },
          another.reconciler,
        )
      ).exceptions.rows,
    ).toEqual([]);
    await expect(
      loadPaymentReconciliationSources(
        { search: original.paymentNumber },
        { ...another.reconciler, organizationId: f.organizationId },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.paymentException.update({
      where: { id: record.id },
      data: { ownerId: f.denied.actorId },
    });
    const reassigned = await loadPaymentReconciliationSources(
      { search: original.paymentNumber },
      f.reconciler,
    );
    expect(reassigned.exceptions.rows[0].owner).toMatchObject({
      id: null,
      role: "Treasury manager",
    });
    expect(await retained()).toEqual(original);
    expect(await finances(f)).toEqual(before);
  });
  it("requires an independent route decision on a legacy approved bank payment; stale review and duplicate confirmation never change its original approval", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const id = await historicalPayment(f, "BANK_TRANSFER", "APPROVED");
    const where = {
      organizationId: f.organizationId,
      sourceId: id,
      eventType: "supplier.payment.request_approved",
    };
    const original = await db.businessEvent.findFirstOrThrow({ where });
    const oldPayment = await db.supplierPayment.findUniqueOrThrow({
      where: { id },
    });
    const before = await finances(f);
    await expect(
      confirmPaymentRelease(
        {
          draft: execution(id),
          expectedRevision: staleRevision,
          idempotencyKey: randomUUID(),
        },
        f.recorder,
      ),
    ).rejects.toMatchObject({ code: "BANK_ROUTE_APPROVAL_REQUIRED" });
    const queue = await loadPaymentReconciliationSources(
      { search: oldPayment.paymentNumber },
      f.reconciler,
    );
    expect(queue.exceptions.rows).toEqual([
      expect.objectContaining({
        id,
        method: "BANK_TRANSFER",
        reasonCode: "BANK_ROUTE_APPROVAL_REQUIRED",
      }),
    ]);
    await expect(
      reviewPaymentRequestApproval(id, f.approver),
    ).rejects.toThrow();
    const stale = await reviewPaymentRequestApproval(id, f.binder);
    expect(stale).toMatchObject({
      operation: "BIND_BANK_ROUTE",
      routeLabel: expect.any(String),
    });
    await db.settlementAccount.update({
      where: { id: f.settlementAccountId },
      data: { approvalStatus: "RETIRED" },
    });
    const replacement = await db.settlementAccount.create({
      data: {
        organizationId: f.organizationId,
        providerAccountId: f.providerAccountId,
        ledgerAccountId: f.ledgerAccountId,
        approvalStatus: "APPROVED",
        approvedAt: new Date(),
        requestedById: f.requester.actorId,
        approvedById: f.approver.actorId,
        effectiveFrom: new Date(Date.now() - 86400000),
      },
    });
    await expect(
      confirmPaymentRequestApproval(
        {
          paymentRequestId: id,
          expectedRevision: stale.revision,
          idempotencyKey: randomUUID(),
        },
        f.binder,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await finances(f)).toEqual(before);
    const current = await reviewPaymentRequestApproval(id, f.binder);
    const decision = {
      paymentRequestId: id,
      expectedRevision: current.revision,
      idempotencyKey: randomUUID(),
    };
    const outcomes = await Promise.all([
      confirmPaymentRequestApproval(decision, f.binder),
      confirmPaymentRequestApproval(decision, f.binder),
    ]);
    expect(outcomes.map((o) => o.replayed).sort()).toEqual([false, true]);
    expect(
      (await confirmPaymentRequestApproval(decision, f.binder)).replayed,
    ).toBe(true);
    const retained = await db.businessEvent.findFirstOrThrow({ where });
    expect(retained).toEqual(original);
    const bindingEvents = await db.businessEvent.findMany({
      where: {
        organizationId: f.organizationId,
        sourceId: id,
        eventType: "supplier.payment.bank_route_bound",
      },
    });
    expect(bindingEvents).toHaveLength(1);
    expect(bindingEvents[0]).toMatchObject({
      actorId: f.binder.actorId,
      status: "APPLIED",
      payload: {
        commandKey: decision.idempotencyKey,
        reviewedRevision: decision.expectedRevision,
        settlementRoute: { settlementAccountId: replacement.id },
      },
    });
    expect(
      (
        await loadPaymentReconciliationSources(
          { search: oldPayment.paymentNumber },
          f.reconciler,
        )
      ).exceptions.rows,
    ).toEqual([]);

    const newPayment = await db.supplierPayment.findUniqueOrThrow({
      where: { id },
    });
    expect(newPayment.approvedById).toBe(oldPayment.approvedById);
    expect(newPayment.approvedAt).toEqual(oldPayment.approvedAt);
    expect(newPayment.metadata).toEqual(oldPayment.metadata);
    const draft = execution(id);
    await expect(previewPaymentRelease(draft, f.binder)).rejects.toMatchObject({
      code: "SOD_VIOLATION",
    });
    const independentReview = await previewPaymentRelease(draft, f.recorder);
    expect(
      (
        await confirmPaymentRelease(
          {
            draft,
            expectedRevision: independentReview.revision,
            idempotencyKey: randomUUID(),
          },
          f.recorder,
        )
      ).ledgerStatus,
    ).toBe("POSTED");
    expect(await finances(f)).toMatchObject({
      paid: "1.00",
      batches: 1,
      journals: 1,
      transactions: 1,
    });
  });
  it("binds a pre-eligibility bank draft at ordinary independent approval and keeps that route for execution", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const id = await historicalPayment(f, "BANK_TRANSFER", "DRAFT");
    const approval = await reviewPaymentRequestApproval(id, f.approver);
    await confirmPaymentRequestApproval(
      {
        paymentRequestId: id,
        expectedRevision: approval.revision,
        idempotencyKey: randomUUID(),
      },
      f.approver,
    );
    const saved = await db.supplierPayment.findUniqueOrThrow({ where: { id } });
    expect((saved.metadata as Prisma.JsonObject).settlementRoute).toMatchObject(
      { settlementAccountId: f.settlementAccountId },
    );
    const draft = execution(id),
      review = await previewPaymentRelease(draft, f.recorder);
    expect(
      (
        await confirmPaymentRelease(
          {
            draft,
            expectedRevision: review.revision,
            idempotencyKey: randomUUID(),
          },
          f.recorder,
        )
      ).ledgerStatus,
    ).toBe("POSTED");
  });
  it("retains the exact recording command through real serialization exhaustion before commit and after a lost success response", async () => {
    const f = await supplierPaymentEligibilityFixture();
    const id = await approveFixturePayment(f, "BANK_TRANSFER");
    const draft = execution(id);
    const review = await previewPaymentRelease(draft, f.recorder);
    const command = {
      draft,
      expectedRevision: review.revision,
      idempotencyKey: randomUUID(),
    };
    const record = () => confirmPaymentRelease(command, f.recorder);
    const before = await finances(f);
    const conflict = { code: "CONCURRENCY_CONFLICT", status: 409 };
    await expect(
      conflictEveryRecordingAttempt(f.recorder.sessionId, record),
    ).rejects.toMatchObject(conflict);
    expect(await finances(f)).toEqual(before);
    expect(
      await db.supplierPayment.findUniqueOrThrow({ where: { id } }),
    ).toMatchObject({
      status: "APPROVED",
      ledgerPostingBatchId: null,
      releasedAt: null,
    });
    const committed = await record();
    expect(committed).toMatchObject({
      replayed: false,
      ledgerStatus: "POSTED",
    });
    const after = await finances(f);
    expect(after).toMatchObject({
      paid: "10.00",
      transactions: 1,
      journals: 1,
      batches: 1,
    });
    // The caller lost the successful reply and presents exactly the original command.
    await expect(
      conflictEveryRecordingAttempt(f.recorder.sessionId, record),
    ).rejects.toMatchObject(conflict);
    expect(await finances(f)).toEqual(after);
    const replay = await record();
    expect(replay).toMatchObject({
      replayed: true,
      requestReference: command.idempotencyKey,
      reviewedRevision: command.expectedRevision,
      executionEventId: committed.executionEventId,
      paymentTransactionId: committed.paymentTransactionId,
      postingBatchId: committed.postingBatchId,
    });
    expect(await finances(f)).toEqual(after);
  });
});
