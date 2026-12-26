import { db } from "@/prisma/db"
import type { TransferActivity, TransferAllocationInput } from "@/types/transferLifecycle"
import type { Prisma } from "@prisma/client"

function readAllocations(value: Prisma.JsonValue | undefined): TransferAllocationInput[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.quantity !== "number") return []
    return [{ quantity: row.quantity,
      ...(typeof row.batchNumber === "string" ? { batchNumber: row.batchNumber } : {}),
      ...(typeof row.expiryDate === "string" ? { expiryDate: row.expiryDate } : {}),
      ...(Array.isArray(row.serialNumbers) ? { serialNumbers: row.serialNumbers.filter((s): s is string => typeof s === "string") } : {}),
    }]
  })
}

export async function readTransferActivity(organizationId: string, transferId: string): Promise<TransferActivity[]> {
  const events = await db.businessEvent.findMany({
    where: { organizationId, sourceType: "STOCK_TRANSFER", sourceId: transferId, status: "APPLIED" },
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    select: { id: true, eventType: true, actorId: true, locationId: true, occurredAt: true, payload: true, metadata: true },
  })
  const actors = await db.user.findMany({ where: { organizationId, id: { in: events.flatMap(event => event.actorId ? [event.actorId] : []) } },
    select: { id: true, firstName: true, lastName: true },
  })
  const names = new Map(actors.map(actor => [actor.id, `${actor.firstName} ${actor.lastName}`.trim()]))
  return events.map(event => {
    const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload) ? event.payload : {}
    const metadata = event.metadata
    return {
      ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) && typeof metadata.custodySubmissionId === "string"
        ? { custodySubmissionId: metadata.custodySubmissionId } : {}),
      id: event.id, operation: typeof payload.operation === "string" ? payload.operation : event.eventType,
      occurredAt: event.occurredAt.toISOString(), actor: names.get(event.actorId ?? "") ?? event.actorId ?? "",
      locationId: event.locationId, notes: typeof payload.notes === "string" ? payload.notes : "",
      lines: Array.isArray(payload.lines) ? payload.lines.flatMap(line =>
        line && typeof line === "object" && !Array.isArray(line) && typeof line.lineId === "string" && typeof line.quantity === "number"
          ? [{ lineId: line.lineId, quantity: line.quantity, ...(Array.isArray(line.allocations) ? { allocations: readAllocations(line.allocations) } : {}) }] : []) : [],
    }
  })
}
