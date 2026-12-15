import { test, expect } from "@playwright/test";
import { decision, signIn, stubServer } from "./child.ts";

const SECRET = "hunter2-Zq9!plain";

/** Answers a secret card the way the server does: a redacted answer, never the value. */
async function stubSecretAnswer(page: import("@playwright/test").Page, s: Awaited<ReturnType<typeof stubServer>>, id: string) {
  const bodies: string[] = [];
  await page.route(`**/v1/decisions/${id}/answer`, async (route) => {
    const raw = route.request().postData() ?? "";
    bodies.push(raw);
    const input = JSON.parse(raw) as { version: number; secret?: string; secret_cancelled?: true };
    const base = s.views.get(id)!;
    const at = new Date().toISOString();
    const next = input.secret_cancelled
      ? { ...base, status: "cancelled", cancel_reason: "利用者が秘密情報の入力をキャンセルしました。", version: input.version + 1, updated_at: at }
      : { ...base, status: "answered", delivery: "waiting", answer: { secret_submitted: true, answered_at: at }, version: input.version + 1, updated_at: at };
    s.views.set(id, next);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(next) });
  });
  return bodies;
}

const secretCard = (id: string) => decision(id, { input_mode: "secret", options: [], title: "APIキー title", context: "BellTeam uses this key." });

/** Everything this page keeps: IndexedDB rows, storage and the DOM. */
async function everythingKept(page: import("@playwright/test").Page) {
  return page.evaluate(async () => {
    const out: string[] = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.documentElement.outerHTML];
    for (const info of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => { const r = indexedDB.open(info.name!); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      for (const name of Array.from(db.objectStoreNames)) {
        const rows = await new Promise<unknown[]>((resolve) => { const q = db.transaction(name).objectStore(name).getAll(); q.onsuccess = () => resolve(q.result); q.onerror = () => resolve([]); });
        for (const row of rows) { try { out.push(JSON.stringify(row)); } catch { /* a CryptoKey is not text */ } }
      }
      db.close();
    }
    return out.join("\n");
  });
}

test("a secret card shows a masked field with a show/hide toggle; submit sends {version, secret}; the value is kept nowhere and the status is redacted", async ({ page }) => {
  const s = await stubServer(page);
  const card = secretCard("K-S1");
  s.open = [card];
  s.views.set("K-S1", card);
  const bodies = await stubSecretAnswer(page, s, "K-S1");
  await signIn(page, s, "/d/K-S1");
  const field = page.getByLabel("Secret", { exact: true });
  await expect(field).toHaveAttribute("type", "password");
  await expect(page.getByRole("radio")).toHaveCount(0); // no options on a secret card
  await field.fill(SECRET);
  await page.getByRole("button", { name: "Show" }).click();
  await expect(field).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide" }).click();
  await expect(field).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Secret sent (the value is not stored)")).toBeVisible();
  expect(bodies).toHaveLength(1);
  expect(JSON.parse(bodies[0]!)).toEqual({ secret: SECRET, version: 1 });
  expect(await everythingKept(page)).not.toContain(SECRET);
  await expect(page.getByRole("button", { name: "Send", exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "History" }).click();
  s.closed = [s.views.get("K-S1")!];
  await page.reload();
  await expect(page.getByText("Secret sent (the value is not stored)")).toBeVisible();
  expect(await everythingKept(page)).not.toContain(SECRET);
});

test("a secret card can be cancelled: {version, secret_cancelled: true}", async ({ page }) => {
  const s = await stubServer(page);
  const card = secretCard("K-S2");
  s.open = [card];
  s.views.set("K-S2", card);
  const bodies = await stubSecretAnswer(page, s, "K-S2");
  await signIn(page, s, "/d/K-S2");
  await page.getByLabel("Secret", { exact: true }).fill(SECRET);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Secret entry was cancelled")).toBeVisible();
  expect(JSON.parse(bodies[0]!)).toEqual({ secret_cancelled: true, version: 1 });
  expect(bodies[0]).not.toContain(SECRET);
});

test("card text in the inbox and the detail view is selectable (copyable)", async ({ page }) => {
  const s = await stubServer(page);
  const card = decision("K-C1", { title: "Copy this title", context: "Copy this background" });
  s.open = [card];
  s.views.set("K-C1", card);
  await signIn(page, s, "/");
  const userSelect = (selector: string) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).userSelect);
  expect(await userSelect(".card-title")).toBe("text");
  expect(await userSelect(".card")).toBe("text");
  await page.getByText("Copy this title").click();
  await expect(page.getByRole("heading", { name: "Copy this title" })).toBeVisible();
  expect(await userSelect(".request-title")).toBe("text");
  await page.getByRole("heading", { name: "Copy this title" }).selectText();
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("Copy this title");
});
