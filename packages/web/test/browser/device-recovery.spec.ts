import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { expect, test } from "@playwright/test";
import { makeDevice } from "../../../server/test/keyhole-signer.ts";
import { decision, signIn, stubServer } from "./child.ts";

test("a registered browser keeps its key through recovery and answers a replacement code", async ({ page }) => {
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
  function issue(nonce: string, account: string) {
    const issued = Math.floor(Date.now() / 1000);
    const fields = [
      { alg: "RS256", kid: "fixture" },
      { iss: "https://accounts.google.com", aud: audience, sub: account, nonce, iat: issued, exp: issued + 60 },
    ].map((field) => Buffer.from(JSON.stringify(field)).toString("base64url")).join(".");
    return `${fields}.${sign("RSA-SHA256", Buffer.from(fields), privateKey).toString("base64url")}`;
  }
  await context.route("https://accounts.google.com/**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const hash = new URLSearchParams({ state: params.get("state")!, id_token: issue(params.get("nonce")!, subject) });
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
  expect(recovered).toBe(true);
  expect(s.leaves).toBe(0);

  const app = "dev.kitepon.approvalbox";
  const { publicKey: replacementKey } = await makeDevice();
  const id = randomBytes(16).toString("base64url");
  const nonce = createHash("sha256").update(["lbl2-code", id, replacementKey, "parent"].join("|")).digest("base64url");
  const request = {
    v: 1, id, k: randomBytes(16).toString("base64url"), a: ["192.168.1.2"], p: 4321,
    t: issue(nonce, subject), dk: replacementKey, r: "parent", w: app,
  };
  const code = `https://login-billing.kitepon.dev/join/${app}#lbc1:${Buffer.from(JSON.stringify(request)).toString("base64url")}`;
  await page.getByLabel("New device's join code").fill(code);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Approve the new device's code" }).click();
  await google.click();
  await expect(page.getByLabel("Paste this reply link on the new phone.")).toHaveValue(new RegExp(`#lbr1:${id}\\.`));

  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByText("title original")).toBeVisible();
});
