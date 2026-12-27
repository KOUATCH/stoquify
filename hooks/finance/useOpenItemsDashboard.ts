"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { hashKey, useQuery } from "@tanstack/react-query"
import { useClientAuth } from "@/hooks/useClientAuth"
import { usePermissions } from "@/hooks/usePermissions"
import { getOpenItemsDashboardAction } from "@/actions/finance/open-items-dashboard.actions"
import { openItemsQueryKey, type OpenItemsDocument } from "@/lib/finance/open-items-query-key"
import type { OpenItemsScope } from "@/services/finance/open-items-dashboard.contract"

class OpenItemsModuleError extends Error {}

const subscribeToHydration = () => () => {}
const clientNavigation = () => false
const documentHydration = () => true
const refreshInterval = 30_000

export function useOpenItemsDashboard(scope: OpenItemsScope, initialDocument?: OpenItemsDocument) {
  // Only a new HTML document may start with the server-authorized report.
  // Client navigation and subsequent permission refreshes must establish their own identity.
  const hydrating = useSyncExternalStore(subscribeToHydration, clientNavigation, documentHydration)
  const [fromDocument] = useState(hydrating)
  const [document, setDocument] = useState(initialDocument)
  const auth = useClientAuth()
  const permissions = usePermissions()
  const userId = auth.user?.id
  const organizationId = permissions.organizationId
  const permissionKey = [...(permissions.permissions ?? [])].sort().join("|")
  const enabled = Boolean(!auth.isLoading && permissions.permissionState === "ready" && userId && organizationId && auth.organizationId === organizationId)
  const documentOrg = document?.report.organization.id
  const compatibleDocument = Boolean(document && hashKey([scope]) === hashKey([document.scope])
    && (!userId || userId === document.userId) && (auth.isLoading || userId === document.userId)
    && (!auth.organizationId || auth.organizationId === documentOrg) && (!organizationId || organizationId === documentOrg)
    && permissions.permissionState !== "error" && permissions.permissionState !== "signed_out"
    && (permissions.permissionState !== "ready" || (enabled && permissionKey === document.permissionKey)))
  // A segment mounted after streaming can use its scoped read once the live
  // browser confirms the actor, without issuing a second ledger request.
  const matchesDocument = compatibleDocument && (enabled || fromDocument)
  useEffect(() => {
    if (!document) return
    if (enabled || !compatibleDocument) {
      setDocument(undefined)
      return
    }
    const timeout = setTimeout(() => setDocument(undefined), refreshInterval)
    return () => clearTimeout(timeout)
  }, [document, compatibleDocument, enabled])
  const usingInitialDocument = matchesDocument && !enabled
  const query = useQuery({
    queryKey: matchesDocument && document
      ? openItemsQueryKey(document.userId, documentOrg, document.permissionKey, scope)
      : openItemsQueryKey(userId, organizationId, permissionKey, scope),
    initialData: matchesDocument ? document?.report : undefined,
    initialDataUpdatedAt: matchesDocument ? document?.verifiedAt : undefined,
    enabled,
    queryFn: async () => {
      const response = await getOpenItemsDashboardAction(scope)
      if (!response.success) {
        if ("reason" in response && response.reason === "locked_module") throw new OpenItemsModuleError(response.error)
        throw new Error(response.error)
      }
      if (response.data.organization.id !== organizationId) throw new Error("Dashboard workspace changed")
      return response.data
    },
    staleTime: matchesDocument ? refreshInterval : 0,
    gcTime: 0,
    retry: false,
    refetchInterval: refreshInterval,
  })
  // Cached values are never shown after denial or a failed refresh.
  const accessState: "error" | "stale_session" | "locked_module" | undefined = permissions.permissionState === "error" ? "error" : permissions.permissionState === "signed_out" ? "stale_session" : !auth.isLoading && permissions.permissionState === "ready" && !enabled ? "stale_session" : query.error instanceof OpenItemsModuleError ? "locked_module" : undefined
  return { ...query, accessState, usingInitialDocument, identity: { userId, organizationId, permissionKey, enabled },
    data: (enabled || usingInitialDocument) && !query.isError ? query.data : undefined }
}
