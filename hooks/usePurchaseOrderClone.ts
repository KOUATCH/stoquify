"use client"

import { useEffect, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { clonePurchaseOrder } from "@/actions/purchaseOrderWorkflow/purchaseOrderSystemAction"
import { localizePath } from "@/i18n/routing"
import type { Locale } from "@/types/bilingual"
import { notify } from "@/lib/notifications/notify"
import { getModuleOperationErrorReason } from "@/lib/modules/module-operation-error"

export function usePurchaseOrderClone(input: { id: string; organizationId: string; actorId: string; allowed: boolean; locale: Locale }) {
  const router = useRouter()
  const client = useQueryClient()
  const t = useTranslations("purchaseOrderClone")
  const requestInFlight = useRef(false)
  const storageKey = `purchase-clone:${input.organizationId}:${input.actorId}:${input.id}`
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<"denied" | "unavailable" | "stopped" | "unknown" | null>(null)
  const mutation = useMutation({ mutationFn: (params: Parameters<typeof clonePurchaseOrder>[0]) => clonePurchaseOrder(params), retry: false })

  useEffect(() => {
    try { setFailure(sessionStorage.getItem(storageKey) ? "unknown" : null) }
    catch { setFailure("unknown") }
  }, [storageKey])

  async function clone() {
    if (requestInFlight.current) return
    if (!input.allowed || !input.actorId) { setFailure("denied"); return }
    requestInFlight.current = true
    setPending(true)
    setFailure(null)
    let confirmed = false
    try {
      // Store only an opaque identity, never purchasing content or credentials.
      const retained = sessionStorage.getItem(storageKey)
      const recoverOnly = Boolean(retained && !retained.startsWith("v2:"))
      const requestId = retained ? retained.replace(/^v2:/, "") : crypto.randomUUID()
      if (!retained) sessionStorage.setItem(storageKey, `v2:${requestId}`)
      const result = await mutation.mutateAsync({ id: input.id, organizationId: input.organizationId, requestId, ...(recoverOnly ? { recoverOnly: true } : {}) })
      if (!result.success || !result.data?.id || !result.data.orderNumber) {
        const reason = getModuleOperationErrorReason(result) ? "stopped" : result.failure ?? "unknown"
        if (!retained && reason !== "unknown") sessionStorage.removeItem(storageKey)
        setFailure(reason)
        return
      }
      confirmed = true
      sessionStorage.removeItem(storageKey)
      void client.invalidateQueries({ queryKey: ["purchase-orders", "list"] })
      void client.invalidateQueries({ queryKey: ["purchase-orders", "summary", input.organizationId] })
      notify.success(t("createdWithNumber", { number: result.data.orderNumber }))
      const destination = result.archived
        ? "/dashboard/purchase-orders"
        : `/dashboard/purchase-orders/${result.data.id}${result.canEdit && result.data.status === "DRAFT" ? "/edit" : ""}`
      router.push(localizePath(destination, input.locale))
      router.refresh()
    } catch {
      setFailure("unknown")
    } finally {
      if (!confirmed) setPending(false)
      if (!confirmed) requestInFlight.current = false
    }
  }

  return { clone, pending, failure, retryBlocked: false }
}
