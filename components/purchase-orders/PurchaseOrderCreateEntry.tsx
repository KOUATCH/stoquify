"use client"

import { useEffect, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { purchaseOrderCreateRequestKey } from "./purchase-order-create-request-storage"

export function PurchaseOrderCreateEntry({ organizationId, actorId, useAuthoring, form, authoring }: {
  organizationId: string
  actorId: string
  useAuthoring: boolean
  form: ReactNode
  authoring: ReactNode
}) {
  const t = useTranslations("purchaseOrderCreationRecovery")
  const [selected, setSelected] = useState<"form" | "authoring" | null>(null)

  useEffect(() => {
    try {
      if (sessionStorage.getItem(purchaseOrderCreateRequestKey(organizationId, actorId, "form"))) {
        setSelected("form")
        return
      }
      if (sessionStorage.getItem(purchaseOrderCreateRequestKey(organizationId, actorId, "authoring"))) {
        setSelected("authoring")
        return
      }
    } catch {
      // The selected form enforces request storage before submitting.
    }
    setSelected(useAuthoring ? "authoring" : "form")
  }, [organizationId, actorId, useAuthoring])

  if (!selected) return <p className="p-4" role="status">{t("checking")}</p>
  return selected === "authoring" ? authoring : form
}
