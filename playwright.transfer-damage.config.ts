import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: "transfer-damage.spec.ts",
  outputDir: ".codex-tmp/transfer-damage-browser/results",
})
