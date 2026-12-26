import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: "customer-receipt-credit.spec.ts",
  timeout: 35 * 60_000,
  outputDir: ".codex-tmp/m12-receipt-credit/browser-results",
})
