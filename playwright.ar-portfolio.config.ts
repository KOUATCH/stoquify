import { defineConfig } from "@playwright/test"
import config from "./playwright.site-shortage.config"

export default defineConfig(config, {
  testMatch: "ar-portfolio-aging.spec.ts",
  outputDir: ".codex-tmp/ar-portfolio-browser/results",
})
