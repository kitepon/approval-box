import { expect, test } from "@playwright/test";
import { decision, signIn, stubServer } from "./child.ts";

// login-billing 0.30.3: a browser is never a parent, so Settings offers no recovery and no code answering.
test("Settings > other devices: explanatory text only, even when the server announces recovery audiences", async ({ page }) => {
  const audience = "web.apps.googleusercontent.com";
  const s = await stubServer(page, {
    config: { google_client_id: audience, recovery_audiences: { apple: [], google: [audience] } },
    open: [decision("original")],
  });
  await signIn(page, s);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByText("This device can't sign in other devices.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: /take over|approve the new device/i })).toHaveCount(0);
});
