import { test, expect, type Page } from "@playwright/test";
// The remote MCP wait page (/oauth/wait): no sign-in; it polls the request and follows the redirect the server gives.
const waiting = { status: "waiting", client_name: "Claude Code（claude.ai → localhost）", loopback: true, code: "ABCD-EFGH", qr_url: "https://x.test/pair?c=ABCD-EFGH", expires_at: new Date(Date.now() + 600_000).toISOString() };
async function stub(page: Page, replies: { poll: () => object; cancel?: object }) {
  const calls: string[] = [];
  await page.route("**/oauth/requests/**", (route) => {
    const request = route.request();
    calls.push(`${request.method()} ${request.headers()["x-request-secret"]}`);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(request.method() === "POST" ? replies.cancel : replies.poll()) });
  });
  return calls;
}

test("waits without sign-in, then follows the approved redirect", async ({ page }) => {
  let approved = false;
  const calls = await stub(page, { poll: () => (approved ? { ...waiting, status: "approved", redirect: "/done?code=c" } : waiting) });
  await page.goto("/oauth/wait#r=id&s=kor_s");
  await expect(page.getByText("ABCD-EFGH")).toBeVisible();
  await expect(page.getByRole("img", { name: "QR code" }).locator("svg")).toBeVisible();
  await expect(page.getByText(waiting.client_name)).toBeVisible();
  approved = true;
  await page.waitForURL("**/done?code=c");
  expect(calls.every((c) => c === "GET kor_s")).toBe(true);
});

test("cancel follows the access_denied redirect; a refused authorization shows the error and polls nothing", async ({ page }) => {
  const calls = await stub(page, { poll: () => waiting, cancel: { ...waiting, status: "denied", redirect: "/done?error=access_denied" } });
  await page.goto("/oauth/wait#r=id&s=kor_s");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.waitForURL("**/done?error=access_denied");
  const before = calls.length;
  await page.goto("/oauth/authorize?client_id=nope");
  await expect(page.getByRole("alert")).toContainText("not valid");
  expect(calls.length).toBe(before);
});

test("without the request in the address, or after too many authorizations, it says so at once and polls nothing", async ({ page }) => {
  const calls = await stub(page, { poll: () => waiting });
  await page.goto("/oauth/wait");
  await expect(page.getByRole("alert")).toContainText("not valid");
  await page.goto("/oauth/wait#error=rate_limited");
  await page.reload();
  await expect(page.getByRole("status")).toContainText("Too many connection attempts");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(calls).toEqual([]);
});
