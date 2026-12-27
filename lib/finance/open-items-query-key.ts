import type { OpenItemsDashboard, OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"

export type OpenItemsDocument = {
  userId: string
  permissionKey: string
  scope: OpenItemsScope
  verifiedAt: number
  report: OpenItemsDashboard
}

export function openItemsQueryKey(userId: string | undefined, organizationId: string | undefined, permissionKey: string, scope: OpenItemsScope) {
  return ["open-items-dashboard", userId, organizationId, permissionKey, scope] as const
}
