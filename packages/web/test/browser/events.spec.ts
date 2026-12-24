import { test, expect, type Page } from "@playwright/test";
import { decision, signIn, stubServer, type Server } from "./child.ts";

/** /v1/events as a stream this test holds: it says nothing until `push`, and it ends only when the page aborts it. */
async function holdStream(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { streams: ReadableStreamDefaultController<Uint8Array>[]; fetch: typeof fetch };
    w.streams = [];
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (!String(input).endsWith("/v1/events")) return real(input, init);
      const body = new ReadableStream<Uint8Array>({ start(c) {
        w.streams.push(c);
        init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      } });
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    };
  });
  return {
    opened: () => page.evaluate(() => (window as unknown as { streams: unknown[] }).streams.length),
    push: (type: string, data: unknown) => page.evaluate(([t, d]) => {
      const s = (window as unknown as { streams: ReadableStreamDefaultController<Uint8Array>[] }).streams;
      s.at(-1)!.enqueue(new TextEncoder().encode(`event: ${t}\ndata: ${d}\n\n`));
    }, [type, JSON.stringify(data)] as const),
  };
}

const count = (s: Server, path: string) => s.calls.filter((c) => c.path === path).length;
const OPEN_LIST = "/v1/decisions?status=pending,held&limit=200";

test("a stream that goes silent is dropped and reopened within 80 s, with one refresh of the open list (F3)", async ({ page }) => {
  await page.clock.install();
  const stream = await holdStream(page);
  const s = await stubServer(page);
  await signIn(page, s, "/");
  await expect.poll(stream.opened).toBe(1);
  await page.clock.runFor(60_000);
  expect(await stream.opened()).toBe(1);
  s.open = [decision("K-N1", { title: "Arrived while silent" })];
  const lists = count(s, OPEN_LIST);
  await page.clock.runFor(20_000);
  await expect.poll(stream.opened).toBe(2);
  await expect(page.getByText("Arrived while silent")).toBeVisible();
  expect(count(s, OPEN_LIST) - lists).toBe(1);
});

test("one answer reads the request at most once, the open list at most twice and sends /stored once; a new item still appears at once (F4)", async ({ page }) => {
  const stream = await holdStream(page);
  const s = await stubServer(page);
  const card = decision("K-A1", { title: "Answer me" });
  s.open = [card];
  s.views.set("K-A1", card);
  await page.route("**/v1/decisions/K-A1/answer", async (route) => {
    const next = { ...card, status: "answered", delivery: "waiting", answer: { option_id: "a", answered_at: new Date().toISOString() }, version: 2, updated_at: new Date().toISOString() };
    s.views.set("K-A1", next);
    s.open = [];
    // The event of this answer can overtake its response.
    await stream.push("decision.updated", { decision_id: "K-A1", version: 2, change: "answered" });
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(next) });
  });
  await signIn(page, s, "/");
  await expect.poll(() => count(s, OPEN_LIST)).toBe(1); // the menu and the inbox share it
  await page.getByText("Answer me").click();
  await expect(page.getByRole("heading", { name: "Answer me" })).toBeVisible();
  await page.getByRole("radio").first().check();
  const before = { detail: count(s, "/v1/decisions/K-A1"), list: count(s, OPEN_LIST) };
  await page.getByRole("button", { name: "Send answer" }).click();
  await expect.poll(() => s.stored.length).toBe(1);
  s.views.set("K-A1", { ...s.views.get("K-A1")!, delivery: "delivered", version: 3 });
  await stream.push("decision.updated", { decision_id: "K-A1", version: 3, change: "delivery" });
  await expect.poll(() => count(s, "/v1/decisions/K-A1") - before.detail).toBe(1);
  await page.waitForTimeout(1500);
  const after = { detail: count(s, "/v1/decisions/K-A1") - before.detail, list: count(s, OPEN_LIST) - before.list, stored: s.stored.length };
  console.log(`F4 one answer: ${JSON.stringify(after)}`);
  expect(after.detail).toBeLessThanOrEqual(1);
  expect(after.list).toBeLessThanOrEqual(2);
  expect(after.stored).toBe(1);
  s.open = [decision("K-A2", { title: "Brand new" })];
  const lists = count(s, OPEN_LIST);
  await stream.push("decision.created", { decision_id: "K-A2", version: 1 });
  await page.getByRole("link", { name: "Inbox" }).click();
  await expect(page.getByText("Brand new")).toBeVisible({ timeout: 2000 });
  expect(count(s, OPEN_LIST) - lists).toBeLessThanOrEqual(2);
});
