import path from "node:path"
import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "./tests/e2e", testMatch: "site-shortage.spec.ts", workers: 1, retries: 0,
  outputDir: path.join(".codex-tmp", "site-shortage-browser", "results"),
  timeout: 1_200_000, expect: { timeout: 180_000 },
  use: { channel: "chrome", headless: true, navigationTimeout: 420_000 },
})
