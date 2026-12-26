"use server"

import type { ServerActionResult } from "@/lib/error-handling/types"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { readTransferDamage, recordTransferDamage } from "@/services/inventory/transfer-damage.service"
import type { TransferDamageCommand, TransferDamageDetail } from "@/types/transferDamage"

import { transferDecisionScope, transferDecisionFailure } from "./transfer-decision-session"

export async function getTransferDamage(input: {
  organizationId: string
  transferId: string
}): Promise<ServerActionResult<TransferDamageDetail & { viewerId: string }>> {
  try {
    const scope = await transferDecisionScope("inventory.levels.read", input.organizationId, input.transferId)
    return { success: true, data: { ...await readTransferDamage(input, scope), viewerId: scope.actorId } }
  } catch (error) {
    return transferDecisionFailure(error)
  }
}

export async function executeTransferDamage(
  input: TransferDamageCommand,
): Promise<ServerActionResult<Awaited<ReturnType<typeof recordTransferDamage>>>> {
  try {
    const finance = input.operation === "WRITE_OFF"
    const permission = finance
      ? "accounting.journal.post"
      : input.operation === "INTAKE"
        ? "inventory.stock.transfer"
        : "inventory.transfer.approve"
    const scope = await transferDecisionScope(permission, input.organizationId, input.transferId, finance)
    const result = await recordTransferDamage(input, scope)
    revalidateAfterCommit({
      tags: [
        "inventory",
        `inventory-${scope.organizationId}`,
        `transfer-${input.transferId}`,
        `transfers-${scope.organizationId}`,
      ],
      paths: [
        { path: "/[locale]/dashboard/inventory/transfers", type: "layout" },
        "/[locale]/dashboard/inventory/loss-control",
      ],
    })
    return { success: true, data: result }
  } catch (error) {
    return transferDecisionFailure(error)
  }
}
