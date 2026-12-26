import path from "node:path"
import { defineConfig } from "@playwright/test"
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "supplier-payment-method-eligibility.spec.ts",
  workers: 1,
  retries: 0,
  outputDir: path.join(
    ".codex-tmp",
    "m05-payment-browser",
    path.basename(process.env.PAYMENT_ELIGIBILITY_BROWSER_MANIFEST ?? "local", ".json"),
  ),
  timeout: 1_500_000,
  expect: { timeout: 120_000 },
  use: { channel: "chrome", headless: true, actionTimeout: 90_000, navigationTimeout: 360_000 },
})
