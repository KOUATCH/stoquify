export type SiteShortage = {
  status: "NORMAL" | "LOW" | "STOCKOUT"
  threshold: number
  source: "ITEM_DEFAULT" | "SITE_OVERRIDE" | "LEGACY_SITE" | "LEGACY_ZERO"
}

export function classifySiteShortage(
  available: number,
  itemDefault: number,
  sitePoint: number,
  mode: "INHERIT" | "OVERRIDE" | null,
): SiteShortage {
  const threshold = mode === "INHERIT" ? itemDefault : sitePoint
  const source = mode === "INHERIT" ? "ITEM_DEFAULT" : mode === "OVERRIDE" ? "SITE_OVERRIDE" :
    sitePoint === 0 ? "LEGACY_ZERO" : "LEGACY_SITE"
  const status = available <= 0 ? "STOCKOUT" : available <= threshold ? "LOW" : "NORMAL"
  return { threshold, source, status }
}
