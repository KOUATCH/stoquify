import { expect, type Browser } from "@playwright/test";

export async function inventoryFixtureSession(
  browser: Browser,
  base: string,
  organizationId: string,
  actor: { email: string; password: string },
  mobile = false,
) {
  const ctx = await browser.newContext({
    baseURL: base,
    viewport: mobile
      ? { width: 390, height: 844 }
      : { width: 1280, height: 900 },
  });
  await ctx.route("**/*", (route) =>
    new URL(route.request().url()).origin === base
      ? route.continue()
      : route.abort(),
  );
  try {
    const response = await ctx.request.post("/api/auth/sign-in/email", {
      data: actor,
      timeout: 360_000,
    });
    expect(response.status()).toBe(200);
    const permissions = await ctx.request.get("/api/me/permissions", {
      timeout: 180_000,
    });
    expect(permissions.ok()).toBeTruthy();
    expect((await permissions.json()).organizationId).toBe(organizationId);
    return ctx;
  } catch (error) {
    await ctx.close();
    throw error;
  }
}
