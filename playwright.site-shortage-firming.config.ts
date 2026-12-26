import { defineConfig } from "@playwright/test";
import config from "./playwright.site-shortage.config";

export default defineConfig(config, {
  testMatch: "site-shortage-firming.spec.ts",
  outputDir: ".codex-tmp/site-shortage-firming-browser/results",
});
