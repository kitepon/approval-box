import { generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "@playwright/test";
import { decision, signIn, stubServer } from "./child.ts";

test("a registered browser keeps its key across cancelled and successful recovery", async ({ page }) => {
  const audience = "web.apps.googleusercontent.com";
  const s = await stubServer(page, {
    config: { google_client_id: audience, recovery_audiences: { apple: [], google: [audience] } },
    open: [decision("original")],
  });
  await signIn(page, s);
  await expect(page.getByText("title original")).toBeVisible();
  const originalKey = s.calls.find(({ key }) => key)?.key?.match(/\bk=([^ ]+)/)?.[1];
  expect(originalKey).toBeTruthy();

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const context = page.context();
  let subject = "different-account";
  await context.route("https://www.googleapis.com/oauth2/v3/certs", (route) => route.fulfill({
    json: { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] },
    headers: { "access-control-allow-origin": "*" },
  }));
  await context.route("https://accounts.google.com/**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const issued = Math.floor(Date.now() / 1000);
    const fields = [
      { alg: "RS256", kid: "fixture" },
      { iss: "https://accounts.google.com", aud: audience, sub: subject, nonce: params.get("nonce"), iat: issued, exp: issued + 60 },
    ].map((field) => Buffer.from(JSON.stringify(field)).toString("base64url")).join(".");
    const token = `${fields}.${sign("RSA-SHA256", Buffer.from(fields), privateKey).toString("base64url")}`;
    const hash = new URLSearchParams({ state: params.get("state")!, id_token: token });
    return route.fulfill({ status: 302, headers: { location: `${params.get("redirect_uri")}#${hash}` } });
  });
  let recovered = false;
  await context.route("**/v1/keys/recovery", (route) => route.fulfill({ json: { entry: "E1", role: "child", parent: "previous-parent" } }));
  await context.route("**/v1/keys/recover", async (route) => {
    expect(await route.request().headerValue("login-billing-key")).toContain(`k=${originalKey} `);
    expect(route.request().postDataJSON()).toEqual({ entry: "E1", parent: "previous-parent" });
    recovered = true;
    return route.fulfill({ json: { entry: "E1", role: "parent" } });
  });
  await context.route("**/v1/keys/me", (route) => route.fulfill({ json: { entry: "E1", role: recovered ? "parent" : "child" } }));

  await page.getByRole("link", { name: "Settings" }).click();
  const recover = page.getByRole("button", { name: "Take over from the old parent device" });
  const google = page.getByRole("button", { name: "Sign in with Google" });
  await recover.click();
  await expect(google).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(recover).toBeEnabled();
  expect(recovered).toBe(false);

  await recover.click();
  await google.click();
  await expect(page.getByRole("alert")).toHaveText("Sign in with your original account.");
  expect(recovered).toBe(false);

  subject = "google-sub-1";
  await recover.click();
  await google.click();
  await expect(page.getByText("This browser is the parent device.")).toBeVisible();
  await expect(page.getByLabel("New device's join code")).toBeVisible();
  expect(recovered).toBe(true);
  expect(s.leaves).toBe(0);
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByText("title original")).toBeVisible();
});
