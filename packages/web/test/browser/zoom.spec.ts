import { test, expect, type Page } from "@playwright/test";
import { decision, signIn, stubServer } from "./child.ts";

// 320x700 at 200% zoom = 160x350 CSS px.
test.use({ viewport: { width: 160, height: 350 } });

const fits = async (page: Page, where: string) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), where).toBe(0);

test("S1 fits at 200% zoom with 44px targets", async ({ page }) => {
  await stubServer(page, { config: { google_client_id: "web.apps.googleusercontent.com", apple_services_id: "dev.kitepon.approvalbox.web" } });
  await page.route("https://appleid.cdn-apple.com/**", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto("/");
  await expect(page.locator("img.app-icon")).toBeVisible();
  await page.getByText("New here?").click();
  await fits(page, "S1");
  for (const target of [page.locator(".first-time summary"), page.getByRole("combobox"), ...await page.locator(".links a").all()]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
});

test("signed-in screens fit at 200% zoom and the four tabs do not overlap", async ({ page }) => {
  const s = await stubServer(page, { open: [decision("K-1")] });
  await signIn(page, s);
  for (const name of ["Inbox", "History", "Connections", "Settings"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await fits(page, name);
  }
  const clipped = await page.locator(".nav-item").evaluateAll((items) => items.filter((i) => i.scrollWidth > i.clientWidth).length);
  expect(clipped).toBe(0);
});

for (const [width, height] of [[1280, 800], [390, 844], [160, 350]] as const) {
  test(`the whole install command is visible at ${width}px on S1 and Connections`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const s = await stubServer(page);
    const whole = async (where: string) => {
      const code = page.locator(".copyline code").first();
      await expect(code).toHaveText("npx -y approval-box@latest setup");
      expect(await code.evaluate((e) => e.scrollWidth - e.clientWidth), where).toBeLessThanOrEqual(0);
      await fits(page, where);
    };
    await page.goto("/");
    await page.getByText("New here?").click();
    await whole("S1");
    await signIn(page, s);
    await page.getByRole("navigation").getByRole("link", { name: "Connections" }).click();
    await whole("S6");
  });
}
