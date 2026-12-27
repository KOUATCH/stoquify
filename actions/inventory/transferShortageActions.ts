"use server"

import type { ServerActionResult } from "@/lib/error-handling/types"
import { revalidateAfterCommit } from "@/services/_shared/cache-revalidation"
import { readTransferShortages, recordTransferShortage } from "@/services/inventory/transfer-shortage.service"
import type { TransferShortageCommand, TransferShortageDetail } from "@/types/transferShortage"

import { transferDecisionScope, transferDecisionFailure } from "./transfer-decision-session"

export async function getTransferShortages(input: {
  organizationId: string
  transferId: string
}): Promise<ServerActionResult<TransferShortageDetail>> {
  try {
    const scope = await transferDecisionScope("inventory.levels.read", input.organizationId, input.transferId)
    return { success: true, data: await readTransferShortages(input, scope) }
  } catch (error) {
    return transferDecisionFailure(error)
  }
}

export async function executeTransferShortage(
  input: TransferShortageCommand,
): Promise<ServerActionResult<Awaited<ReturnType<typeof recordTransferShortage>>>> {
  try {
    const finance = input.operation === "WRITE_OFF"
    const permission = finance
      ? "accounting.journal.post"
      : input.operation === "REPORT"
        ? "inventory.stock.transfer"
        : "inventory.transfer.approve"
    const scope = await transferDecisionScope(permission, input.organizationId, input.transferId, finance)
    const result = await recordTransferShortage(input, scope)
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
