import { defineConfig } from "@playwright/test";
import config from "./playwright.site-shortage.config";

export default defineConfig(config, {
  testMatch: "site-supply.spec.ts",
  outputDir: ".codex-tmp/site-supply-browser/results",
});
