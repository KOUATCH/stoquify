import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: "customer-remittance.spec.ts",
  outputDir: ".codex-tmp/m12-receipts/browser-results",
})
