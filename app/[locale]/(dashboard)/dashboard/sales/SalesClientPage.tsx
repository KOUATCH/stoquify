"use client"

import SalesDashboard from "@/components/analytics/SalesDashboard"

export default function SalesClientPage({ quoteLocale }: { quoteLocale?: "en" | "fr" }) {
  return <SalesDashboard quoteLocale={quoteLocale} />
}
