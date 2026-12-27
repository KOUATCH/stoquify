import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: "trade-shipments.spec.ts",
  outputDir: ".codex-tmp/m10b-custody/browser-results",
})
