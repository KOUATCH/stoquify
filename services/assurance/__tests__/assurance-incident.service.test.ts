jest.mock("server-only", () => ({}))

jest.mock("@/prisma/db", () => ({
  db: mockPrismaClient(),
}))

function mockPrismaClient() {
  const client = {
    $transaction: jest.fn(),
    workflowAssuranceIncident: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    workflowAssuranceIncidentEvent: {
      create: jest.fn(),
    },
    workflowAssuranceAlertDelivery: {
      upsert: jest.fn(),
    },
    workflowAssuranceWaiver: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    user: {
      findFirst: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
  }
  client.$transaction.mockImplementation((handler) => handler(client))

  return client
}

import { db } from "@/prisma/db"

import {
  INITIAL_WORKFLOW_ASSURANCE_CHECK_DEFINITIONS,
  normalizeAssuranceResult,
} from "../assurance-registry-contracts"
import {
  approveWorkflowAssuranceWaiver,
  assignWorkflowAssuranceIncident,
  requestWorkflowAssuranceWaiver,
  reopenWorkflowAssuranceIncident,
  resolveWorkflowAssuranceIncident,
  upsertWorkflowAssuranceIncidentFromResult,
} from "../assurance-incident.service"

const mockDb = db as unknown as {
  $transaction: jest.Mock
  workflowAssuranceIncident: {
    findUnique: jest.Mock
    findFirst: jest.Mock
    create: jest.Mock
    update: jest.Mock
  }
  workflowAssuranceIncidentEvent: {
    create: jest.Mock
  }
  workflowAssuranceAlertDelivery: {
    upsert: jest.Mock
  }
  workflowAssuranceWaiver: {
    create: jest.Mock
    findFirst: jest.Mock
    update: jest.Mock
  }
  user: {
    findFirst: jest.Mock
  }
  auditLog: {
    create: jest.Mock
  }
}

const definition = INITIAL_WORKFLOW_ASSURANCE_CHECK_DEFINITIONS[0]

describe("workflow assurance incident service", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockDb.$transaction.mockImplementation((handler) => handler(mockDb))
    mockDb.user.findFirst.mockResolvedValue({ id: "user-2" })
  })

  it("creates a durable incident with event, alert delivery, and audit history", async () => {
    const result = failedResult("hash-1")
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.create.mockImplementation(async ({ data }) =>
      incidentRecord({
        ...data,
        id: "incident-1",
      }),
    )
    mockDb.workflowAssuranceAlertDelivery.upsert.mockResolvedValue({ id: "delivery-1" })
    mockDb.workflowAssuranceIncidentEvent.create.mockResolvedValue({ id: "event-1" })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      checkRunId: "run-1",
      definition,
      result,
      actorId: "user-1",
    })

    expect(incident?.id).toBe("incident-1")
    expect(incident?.evidenceGrade).toBe("blocked")
    expect(incident?.proofSummary.freshness).toBe("blocked")
    expect(incident?.redactions).toEqual([])
    expect(mockDb.workflowAssuranceIncident.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: "org-1",
          definitionId: "definition-1",
          checkRunId: "run-1",
          checkKey: definition.checkKey,
          status: "OPEN",
          severity: "BLOCKING",
          sourceType: "journal_entries",
          sourceId: "aggregate",
          sourceHash: "hash-1",
          evidenceGrade: "blocked",
        }),
      }),
    )
    expect(mockDb.workflowAssuranceIncident.findUnique).toHaveBeenCalledWith({
      where: {
        workflow_assurance_incident_identity_key: {
          organizationId: "org-1",
          checkKey: definition.checkKey,
          definitionVersion: definition.version,
          sourceType: "journal_entries",
          sourceId: "aggregate",
        },
      },
    })
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "CREATED", toStatus: "OPEN" }),
      }),
    )
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          channel: "IN_APP",
          status: "PENDING",
          dedupeKey: `created:${result.fingerprint}:hash-1`,
        }),
      }),
    )
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "WORKFLOW_ASSURANCE_INCIDENT_CREATED" }),
      }),
    )
  })

  it("dedupes unchanged source failures and increments occurrence history", async () => {
    const existing = incidentRecord({
      id: "incident-1",
      sourceHash: "hash-1",
      fingerprint: "fingerprint-1",
      occurrenceCount: 2,
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(existing)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...existing,
      occurrenceCount: 3,
      lastDetectedAt: new Date("2026-06-21T09:00:00.000Z"),
    })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result: failedResult("hash-1", "fingerprint-1"),
    })

    expect(incident?.occurrenceCount).toBe(3)
    expect(mockDb.workflowAssuranceIncident.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          occurrenceCount: { increment: 1 },
        }),
      }),
    )
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "DUPLICATE_DETECTED" }),
      }),
    )
  })

  it("updates one active case and records source drift without another alert", async () => {
    const result = failedResult("new-hash")
    const existing = incidentRecord({
      id: "incident-1",
      sourceHash: "old-hash",
      fingerprint: result.fingerprint,
      occurrenceCount: 1,
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(existing)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...existing,
      sourceHash: "new-hash",
      occurrenceCount: 2,
    })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result,
    })

    expect(incident?.id).toBe("incident-1")
    expect(incident?.sourceHash).toBe("new-hash")
    expect(mockDb.workflowAssuranceIncident.create).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: "SOURCE_CHANGED",
          fromStatus: "OPEN",
          toStatus: "OPEN",
        }),
      }),
    )
    expect(mockDb.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "WORKFLOW_ASSURANCE_INCIDENT_SOURCE_CHANGED",
        }),
      }),
    )
  })

  it("preserves suppression when source evidence changes", async () => {
    const result = failedResult("new-hash")
    const suppressed = incidentRecord({
      id: "incident-1",
      status: "SUPPRESSED",
      sourceHash: "old-hash",
      fingerprint: result.fingerprint,
      suppressedAt: new Date("2026-06-20T08:00:00.000Z"),
      suppressedById: "user-2",
      suppressionReason: "Approved maintenance window",
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(suppressed)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...suppressed,
      sourceHash: "new-hash",
      occurrenceCount: 2,
    })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result,
    })

    expect(incident?.status).toBe("suppressed")
    expect(mockDb.workflowAssuranceIncident.update.mock.calls[0][0].data).not.toHaveProperty("status")
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: "SOURCE_CHANGED",
          fromStatus: "SUPPRESSED",
          toStatus: "SUPPRESSED",
          metadata: expect.objectContaining({ suppressionPreserved: true }),
        }),
      }),
    )
  })

  it("retries a unique or serialization race and converges on the committed case", async () => {
    const result = failedResult("hash-1")
    const existing = incidentRecord({
      id: "incident-1",
      sourceHash: "hash-1",
      fingerprint: result.fingerprint,
    })
    mockDb.$transaction.mockRejectedValueOnce({ code: "P2034" }).mockImplementationOnce((handler) => handler(mockDb))
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(existing)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...existing,
      occurrenceCount: 2,
    })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result,
    })

    expect(incident?.id).toBe("incident-1")
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2)
    expect(mockDb.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    })
    expect(mockDb.workflowAssuranceIncident.create).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).not.toHaveBeenCalled()
  })

  it("returns a safe typed error when incident upsert fails with an unknown transaction error", async () => {
    mockDb.$transaction.mockRejectedValueOnce(new Error("database password leaked in provider detail"))

    await expect(
      upsertWorkflowAssuranceIncidentFromResult({
        organizationId: "org-1",
        definitionId: "definition-1",
        definition,
        result: failedResult("hash-1"),
      }),
    ).rejects.toMatchObject({
      name: "BusinessRuleError",
      message: "Workflow assurance incident could not be recorded safely.",
    })
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1)
  })

  it("returns a safe typed error when incident upsert cannot converge after retryable races", async () => {
    mockDb.$transaction.mockRejectedValue({ code: "P2034" })

    await expect(
      upsertWorkflowAssuranceIncidentFromResult({
        organizationId: "org-1",
        definitionId: "definition-1",
        definition,
        result: failedResult("hash-1"),
      }),
    ).rejects.toMatchObject({
      name: "BusinessRuleError",
      message: "Workflow assurance incident could not converge on one logical identity.",
    })
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2)
  })

  it("reopens a resolved incident when the same identity has newer source evidence", async () => {
    const resolved = incidentRecord({
      id: "incident-1",
      status: "RESOLVED",
      sourceHash: "old-hash",
      fingerprint: "fingerprint-1",
      resolvedAt: new Date("2026-06-20T08:00:00.000Z"),
      resolvedById: "user-2",
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(resolved)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...resolved,
      status: "REOPENED",
      sourceHash: "new-hash",
      reopenedAt: new Date("2026-06-21T09:00:00.000Z"),
      resolvedAt: null,
      resolvedById: null,
    })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result: failedResult("new-hash", "fingerprint-1"),
    })

    expect(incident?.status).toBe("reopened")
    expect(incident?.sourceHash).toBe("new-hash")
    expect(incident?.evidenceGrade).toBe("blocked")
    expect(incident?.proofSummary.freshness).toBe("stale")
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).toHaveBeenCalled()
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "REOPENED", fromStatus: "RESOLVED", toStatus: "REOPENED" }),
      }),
    )
    expect(mockDb.workflowAssuranceIncident.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          resolutionNote: null,
          suppressedAt: null,
          suppressedById: null,
          suppressionReason: null,
          closedAt: null,
        }),
      }),
    )
  })

  it("keeps evidence grade server-owned when result metadata claims a stronger grade", async () => {
    const result = normalizeAssuranceResult({
      organizationId: "org-1",
      checkKey: definition.checkKey,
      status: "failed",
      severity: "blocking",
      sourceType: "journal_entries",
      sourceId: "aggregate",
      sourceHash: "hash-client-grade",
      metadata: { evidenceGrade: "certified" },
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.create.mockImplementation(async ({ data }) =>
      incidentRecord({
        ...data,
        id: "incident-client-grade",
      }),
    )
    mockDb.workflowAssuranceAlertDelivery.upsert.mockResolvedValue({ id: "delivery-1" })
    mockDb.workflowAssuranceIncidentEvent.create.mockResolvedValue({ id: "event-1" })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result,
    })

    expect(mockDb.workflowAssuranceIncident.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          evidenceGrade: "blocked",
          metadata: expect.objectContaining({
            resultMetadata: expect.objectContaining({ evidenceGrade: "certified" }),
          }),
        }),
      }),
    )
    expect(incident?.evidenceGrade).toBe("blocked")
    expect(incident?.metadata).toEqual(
      expect.objectContaining({
        resultMetadata: expect.objectContaining({ evidenceGrade: "certified" }),
      }),
    )
  })

  it("projects supported proof subjects from incident evidence links", async () => {
    const result = normalizeAssuranceResult({
      organizationId: "org-1",
      checkKey: definition.checkKey,
      status: "failed",
      severity: "blocking",
      sourceType: "workflow_assurance_check",
      sourceId: definition.checkKey,
      sourceHash: "hash-proof",
      evidenceLinks: [
        {
          sourceTable: "journal_entries",
          sourceId: "journal-entry-1",
          sourceHash: "journal-hash-1",
          label: "Journal entry JE-1",
          route: "/dashboard/accounting/journals/journal-entry-1",
        },
      ],
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.create.mockImplementation(async ({ data }) =>
      incidentRecord({
        ...data,
        id: "incident-proof",
      }),
    )
    mockDb.workflowAssuranceAlertDelivery.upsert.mockResolvedValue({ id: "delivery-1" })
    mockDb.workflowAssuranceIncidentEvent.create.mockResolvedValue({ id: "event-1" })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-1",
      definition,
      result,
    })

    expect(incident?.sourceLabel).toBe("Journal entry JE-1")
    expect(incident?.sourceLinks[0]).toEqual(
      expect.objectContaining({
        sourceTable: "journal_entries",
        sourceId: "journal-entry-1",
      }),
    )
    expect(incident?.proofSubject).toEqual({
      subjectType: "journal.entry",
      subjectId: "journal-entry-1",
      available: true,
    })
    expect(incident?.proofSummary.proofSubject).toEqual(incident?.proofSubject)
  })

  it("redacts sensitive incident evidence and notification details by default", async () => {
    const payrollDefinition = {
      ...definition,
      checkKey: "payroll.destination.evidence.required",
      workflow: "payroll" as const,
      moduleSlug: "payroll",
      invariantName: "Payroll payment destinations must keep source evidence.",
      actionRoute: "/dashboard/payroll/runs",
      ownerRole: "payroll_manager",
      sourceTables: ["payroll_runs", "payroll_payment_batches"],
    }
    const result = normalizeAssuranceResult({
      organizationId: "org-1",
      checkKey: payrollDefinition.checkKey,
      status: "failed",
      severity: "blocking",
      sourceType: "payroll_payment_batches",
      sourceId: "payroll-batch-123",
      sourceHash: "hash-payroll",
      message: "Payroll destination MTN-ACCOUNT-555-0100 failed evidence verification.",
      metadata: { payrollDestination: "MTN-ACCOUNT-555-0100" },
      evidenceLinks: [
        {
          sourceTable: "payroll_runs",
          sourceId: "payroll-run-1",
          label: "Payroll run June",
          route: "/dashboard/payroll/runs/payroll-run-1",
        },
      ],
    })
    mockDb.workflowAssuranceIncident.findUnique.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(null)
    mockDb.workflowAssuranceIncident.create.mockImplementation(async ({ data }) =>
      incidentRecord({
        ...data,
        id: "incident-payroll",
      }),
    )
    mockDb.workflowAssuranceAlertDelivery.upsert.mockResolvedValue({ id: "delivery-1" })
    mockDb.workflowAssuranceIncidentEvent.create.mockResolvedValue({ id: "event-1" })
    mockDb.auditLog.create.mockResolvedValue({ id: "audit-1" })

    const incident = await upsertWorkflowAssuranceIncidentFromResult({
      organizationId: "org-1",
      definitionId: "definition-payroll",
      definition: payrollDefinition,
      result,
    })

    expect(incident?.sourceId).toBe("[REDACTED:PAYROLL]")
    expect(incident?.sourceLabel).toBe("Redacted evidence")
    expect(incident?.metadata).toEqual(
      expect.objectContaining({
        redacted: true,
        policy: "kontava-payroll-person-redaction-policy",
      }),
    )
    expect(incident?.sourceLinks[0]).toEqual(
      expect.objectContaining({
        label: "Redacted evidence",
        sourceId: "[REDACTED:PAYROLL]",
      }),
    )
    expect(incident?.redactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "sourceId",
          policy: "kontava-payroll-person-redaction-policy",
        }),
        expect.objectContaining({
          field: "metadata",
          policy: "kontava-payroll-person-redaction-policy",
        }),
      ]),
    )
    expect(mockDb.workflowAssuranceAlertDelivery.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          message: "Workflow assurance incident requires review. Sensitive evidence details are protected.",
        }),
      }),
    )
  })

  it("requires a resolution note and records resolved state transitions", async () => {
    const open = incidentRecord({ id: "incident-1", status: "OPEN" })
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(open)
    mockDb.workflowAssuranceIncident.update.mockResolvedValue({
      ...open,
      status: "RESOLVED",
      resolvedAt: new Date("2026-06-21T09:00:00.000Z"),
      resolvedById: "user-1",
      resolutionNote: "Source links repaired.",
    })

    const incident = await resolveWorkflowAssuranceIncident({
      organizationId: "org-1",
      incidentId: "incident-1",
      actorId: "user-1",
      note: "Source links repaired.",
      currentSourceHash: "hash-1",
    })

    expect(incident.status).toBe("resolved")
    expect(mockDb.workflowAssuranceIncidentEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ eventType: "RESOLVED", fromStatus: "OPEN", toStatus: "RESOLVED" }),
      }),
    )
  })

  it("requires current source hash confirmation before resolving an incident", async () => {
    const open = incidentRecord({ id: "incident-1", status: "OPEN", sourceHash: "hash-current" })
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(open)

    await expect(
      resolveWorkflowAssuranceIncident({
        organizationId: "org-1",
        incidentId: "incident-1",
        actorId: "user-1",
        note: "Reviewed stale evidence.",
        currentSourceHash: "hash-stale",
      }),
    ).rejects.toThrow(/source changed before resolution/i)

    expect(mockDb.workflowAssuranceIncident.update).not.toHaveBeenCalled()
    expect(mockDb.workflowAssuranceIncidentEvent.create).not.toHaveBeenCalled()
  })

  it("blocks lifecycle transitions that are not legal from the current status", async () => {
    const open = incidentRecord({ id: "incident-1", status: "OPEN" })
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(open)

    await expect(
      reopenWorkflowAssuranceIncident({
        organizationId: "org-1",
        incidentId: "incident-1",
        actorId: "user-1",
      }),
    ).rejects.toThrow(/transition is not allowed/i)

    expect(mockDb.workflowAssuranceIncident.update).not.toHaveBeenCalled()
  })

  it("refuses legacy assignments without a trusted session, revision and request identity", async () => {
    await expect(assignWorkflowAssuranceIncident({organizationId: "org-1", incidentId: "incident-1", actorId: "user-1", ownerId: "owner-1"} as never)).rejects.toThrow(/session, source revision and assignment request/i)
    expect(mockDb.workflowAssuranceIncident.update).not.toHaveBeenCalled()
  })
  it("enforces maker-checker on waiver approval", async () => {
    const open = incidentRecord({ id: "incident-1", status: "OPEN" })
    mockDb.workflowAssuranceIncident.findFirst.mockResolvedValue(open)
    mockDb.workflowAssuranceWaiver.create.mockImplementation(async ({ data }) => waiverRecord(data))
    const waiverExpiresAt = futureWaiverExpiry()

    const waiver = await requestWorkflowAssuranceWaiver({
      organizationId: "org-1",
      incidentId: "incident-1",
      actorId: "user-1",
      reason: "Supplier evidence is delayed but accountant has external proof.",
      evidenceHash: "sha256-waiver-proof",
      expiresAt: waiverExpiresAt,
    })

    mockDb.workflowAssuranceWaiver.findFirst.mockResolvedValue({
      ...waiverRecord({
        id: waiver.id,
        incidentId: "incident-1",
        requesterId: "user-1",
        expiresAt: waiverExpiresAt,
      }),
      incident: open,
    })

    await expect(
      approveWorkflowAssuranceWaiver({
        organizationId: "org-1",
        waiverId: waiver.id,
        actorId: "user-1",
      }),
    ).rejects.toThrow(/requester cannot approve/i)
  })

  it("rejects a result whose version is outside the server-owned definition identity", async () => {
    const result = normalizeAssuranceResult({
      organizationId: "org-1",
      checkKey: definition.checkKey,
      definitionVersion: definition.version + 1,
      status: "failed",
      sourceType: "journal_entries",
      sourceId: "aggregate",
      sourceHash: "hash-version-2",
    })

    await expect(
      upsertWorkflowAssuranceIncidentFromResult({
        organizationId: "org-1",
        definitionId: "definition-1",
        definition,
        result,
      }),
    ).rejects.toThrow(/server-owned definition/i)
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })
})

function futureWaiverExpiry() {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
}

function failedResult(sourceHash: string, fingerprint = "fingerprint-1") {
  return normalizeAssuranceResult({
    organizationId: "org-1",
    checkKey: definition.checkKey,
    status: "failed",
    severity: "blocking",
    sourceType: "journal_entries",
    sourceId: "aggregate",
    sourceHash,
    metadata: { missingSourceLinkCount: 1, rawPayload: { secret: "hidden" } },
  }) satisfies ReturnType<typeof normalizeAssuranceResult> & { fingerprint: string }
}

function incidentRecord(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-06-21T08:00:00.000Z")
  return {
    id: "incident-1",
    organizationId: "org-1",
    definitionId: "definition-1",
    checkRunId: "run-1",
    checkKey: definition.checkKey,
    definitionVersion: 1,
    workflow: "LEDGER",
    moduleSlug: "accounting",
    sourceType: "journal_entries",
    sourceId: "aggregate",
    sourceHash: "hash-1",
    fingerprint: "fingerprint-1",
    title: definition.invariantName,
    detail: "Posted source-backed journal entries are missing accounting source links.",
    severity: "BLOCKING",
    status: "OPEN",
    evidenceGrade: "blocked",
    sourceLinks: [],
    assignedRole: "accountant",
    ownerId: null,
    dueAt: null,
    actionRoute: definition.actionRoute,
    firstDetectedAt: now,
    lastDetectedAt: now,
    resolvedAt: null,
    resolvedById: null,
    reopenedAt: null,
    suppressedAt: null,
    suppressedById: null,
    closedAt: null,
    occurrenceCount: 1,
    resolutionNote: null,
    suppressionReason: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function waiverRecord(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-06-21T08:00:00.000Z")
  return {
    id: "waiver-1",
    organizationId: "org-1",
    incidentId: "incident-1",
    status: "REQUESTED",
    requesterId: "user-1",
    approverId: null,
    reason: "Supplier evidence is delayed but accountant has external proof.",
    evidenceHash: "sha256-waiver-proof",
    expiresAt: new Date("2026-07-01T00:00:00.000Z"),
    requestedAt: now,
    approvedAt: null,
    rejectedAt: null,
    revokedAt: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

// Mocked transaction-boundary evidence; not a concurrent PostgreSQL test.
it("returns a recoverable assignment conflict for serialization failure without blind retries", async () => {
  mockDb.$transaction.mockClear()
  mockDb.$transaction.mockRejectedValueOnce({code: "P2034"})
  await expect(assignWorkflowAssuranceIncident({organizationId: "org-1", incidentId: "incident-1", actorId: "user-1", ownerId: "owner-1", expectedRevision: "a".repeat(64), requestId: "11111111-1111-4111-8111-111111111111", session: {id: "session", token: "synthetic"}})).rejects.toThrow(/refresh/i)
  expect(mockDb.$transaction).toHaveBeenCalledTimes(1)
  expect(mockDb.$transaction).toHaveBeenCalledWith(expect.any(Function), {isolationLevel: "Serializable"})
})
