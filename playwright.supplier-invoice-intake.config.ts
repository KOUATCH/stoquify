import { defineConfig } from "@playwright/test"

// The disposable app, database, gateway and private manifest are provisioned separately.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "supplier-invoice-document-intake.spec.ts",
  workers: 1,
  retries: 0,
  timeout: 600_000,
  expect: { timeout: 120_000 },
  outputDir: ".codex-tmp/supplier-invoice-intake/browser-results",
  use: { channel: "chrome", headless: true, trace: "off", video: "off", navigationTimeout: 240_000 },
})
