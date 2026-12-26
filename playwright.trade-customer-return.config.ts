import { defineConfig } from "@playwright/test"
import base from "./playwright.site-shortage.config"

export default defineConfig(base, {
  testMatch: "trade-customer-return.spec.ts",
  outputDir: ".codex-tmp/m10c-return/browser-results",
})
