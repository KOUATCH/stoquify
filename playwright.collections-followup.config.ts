import { defineConfig } from "@playwright/test"
import base from "./playwright.site-shortage.config"

export default defineConfig(base, { testMatch: "collections-followup.spec.ts", outputDir: ".codex-tmp/m13-collections/browser-results" })
