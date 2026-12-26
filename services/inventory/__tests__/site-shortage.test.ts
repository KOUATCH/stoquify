import { classifySiteShortage } from "../site-shortage"

it.each([
  [2, 5, 0, "OVERRIDE", "NORMAL", 0, "SITE_OVERRIDE"],
  [2, 0, 5, "OVERRIDE", "LOW", 5, "SITE_OVERRIDE"],
  [0, 0, 0, "INHERIT", "STOCKOUT", 0, "ITEM_DEFAULT"],
  [-1, 5, 5, "OVERRIDE", "STOCKOUT", 5, "SITE_OVERRIDE"],
  [2, 5, 0, null, "NORMAL", 0, "LEGACY_ZERO"],
  [2, 0, 5, null, "LOW", 5, "LEGACY_SITE"],
  [0.125, 0.125, 3, "INHERIT", "LOW", 0.125, "ITEM_DEFAULT"],
] as const)("classifies %s available with default %s and site %s/%s as %s", (available, item, site, mode, status, threshold, source) => {
  expect(classifySiteShortage(available, item, site, mode)).toEqual({ status, threshold, source })
})
