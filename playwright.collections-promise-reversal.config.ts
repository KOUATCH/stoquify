import { defineConfig } from "@playwright/test"
import base from "./playwright.site-shortage.config"

export default defineConfig(base, {
  testMatch: "collections-promise-reversal.spec.ts",
  outputDir: ".codex-tmp/m13-collections/reversal-browser-results",
})
