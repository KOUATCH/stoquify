"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { getTransferDamage } from "@/actions/inventory/transferDamageActions"
import { TransferKeys } from "./useTransferQueries"

export function useTransferDamage(organizationId: string, transferId: string, readError: string) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: [...TransferKeys.detail(transferId, organizationId), "damage"],
    queryFn: async () => {
      const result = await getTransferDamage({ organizationId, transferId })
      if (!result.success || !result.data) throw new Error(result.error?.userMessage || readError)
      return result.data
    },
    retry: false,
  })
  async function refreshRelated() {
    await Promise.all([
      query.refetch(),
      client.invalidateQueries({ queryKey: ["transfer-shortages", organizationId, transferId] }),
      client.invalidateQueries({ queryKey: ["inventory"] }),
    ])
  }
  return { query, refreshRelated }
}
