"use client"

import { useLocale } from "next-intl"

import { commercialAgentsCopy } from "@/components/commercial-agents/commercial-agents-copy"
import { DashboardLoadingState } from "@/components/dashboard/DashboardLoadingState"

export default function CommercialAgentsLoading() {
  const locale = useLocale() === "fr" ? "fr" : "en"
  return <DashboardLoadingState embedded locale={locale} title={commercialAgentsCopy[locale].title} />
}
