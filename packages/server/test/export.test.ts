import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Accounts } from "../src/accounts.ts";
import { Attachments } from "../src/attachments.ts";
import { openDb } from "../src/db.ts";
import { Decisions } from "../src/decisions.ts";
import { ApiError } from "../src/errors.ts";
import { EventHub } from "../src/events.ts";
import { createApp } from "../src/http.ts";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png")]);

test("書き出し: 添付を1つずつ流し、消えた添付は null、途中の失敗は切れた応答にする（F11）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-exp-"));
  const db = openDb(":memory:");
  const events = new EventHub(db);
  const entitled = new Set<string>();
  const accounts = new Accounts(db, events, "store", entitled);
  const decisions = new Decisions(db, events);
  const attachments = new Attachments(db, dir);
  const app = createApp({ db, accounts, decisions, events, publicUrl: "https://kb.test", attachments });
  const userId = accounts.createUser();
  entitled.add(userId);
  const { session } = await accounts.issueSession(userId, "test");
  const conn = await accounts.createConnection(userId, "pc", "linux", ["claude-code"]);
  const me = { id: conn.id, user_id: userId, label: "pc", os: "linux" };
  const input = { title: "画面の直し方を決めてほしい", context: "崩れている画面がある", options: [{ id: "a", label: "今すぐ画面を直す" }, { id: "b", label: "次の版で画面を直す" }], urgency: "normal" as const, session_label: "web", client: "claude-code" };
  let check_token = "";
  try { await decisions.create(me, input); } catch (error) { check_token = (error as { extra: { check_token: string } }).extra.check_token; }
  const { id } = await decisions.create(me, { ...input, check_token });
  const ids: string[] = [];
  for (const name of ["one.png", "two.png"]) {
    const res = await app.request(`/v1/decisions/${id}/attachments?name=${name}`, { method: "POST", headers: { authorization: `Bearer ${session}`, "content-type": "image/png", "idempotency-key": name }, body: new Uint8Array(PNG) });
    ids.push(((await res.json()) as { id: string }).id);
  }
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  const get = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/me/export`, { headers: { authorization: `Bearer ${session}` } });
  try {
    const whole = (await (await get()).json()) as Record<string, any>;
    assert.deepEqual(Object.keys(whole), ["format", "exported_at", "account", "decisions", "attachments", "connections", "devices", "setup_checks"]);
    assert.deepEqual(Object.keys(whole.attachments[0]), ["id", "decision_id", "purpose", "name", "content_type", "kind", "size", "sha256", "created_at", "data_base64"]);
    assert.deepEqual(whole.attachments.map((a: any) => a.data_base64), [PNG.toString("base64"), PNG.toString("base64")]);
    const read = attachments.readForUser.bind(attachments);
    let calls = 0;
    attachments.readForUser = async (...args) => { if (++calls === 2) throw new ApiError("store_unavailable", "鍵が使えません。"); return read(...args); };
    const cut = await get();
    assert.equal(cut.status, 200);
    await assert.rejects(cut.text());
    attachments.readForUser = read;
    unlinkSync(join(dir, ids[0]!));
    const gone = (await (await get()).json()) as Record<string, any>;
    assert.deepEqual(gone.attachments.map((a: any) => a.data_base64).sort(), [PNG.toString("base64"), null].sort());
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
