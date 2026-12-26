import { defineConfig } from "@playwright/test";
import path from "node:path";

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: process.env.RUN_TRANSFER_SHORTAGE_BROWSER === "1" ? "transfer-shortage.spec.ts" : "transfer-containment.spec.ts",
  outputDir: path.join(
    ".codex-tmp",
    "transfer-containment-browser",
    path.basename(process.env.TRANSFER_BROWSER_MANIFEST ?? "local", ".json"),
  ),
  workers: 1,
  retries: 0,
  timeout: 720_000,
  expect: { timeout: 45_000 },
  use: { channel: "chrome", headless: true, navigationTimeout: 300_000 },
});
