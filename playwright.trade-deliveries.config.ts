import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: ["trade-delivery-credit.spec.ts", "tracked-trade-delivery.spec.ts", "trade-invoice-origins.spec.ts"],
  outputDir: ".codex-tmp/trade-delivery-browser/results",
})
