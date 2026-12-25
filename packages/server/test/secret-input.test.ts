import { test } from "node:test";
import assert from "node:assert/strict";
import { Accounts } from "../src/accounts.ts";
import { openDb } from "../src/db.ts";
import { Decisions } from "../src/decisions.ts";
import { EventHub } from "../src/events.ts";
import { createApp } from "../src/http.ts";

const SECRET = "hunter2-Zq9!plain";

async function setup() {
  const db = openDb(":memory:");
  const events = new EventHub(db);
  const entitled = new Set<string>();
  const accounts = new Accounts(db, events, "store", entitled);
  const decisions = new Decisions(db, events);
  const app = createApp({ db, accounts, decisions, events, publicUrl: "https://kb.test" });
  const userId = accounts.createUser();
  entitled.add(userId);
  const { session } = await accounts.issueSession(userId, "user");
  const { session: bellteam } = await accounts.issueSession(userId, "bt", "bellteam");
  const call = async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await app.request(path, {
      method, headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), "content-type": "application/json", ...opts.headers },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, res };
  };
  const card = async (extra: Record<string, unknown> = {}) => {
    const made = await call("POST", "/v1/decisions", { token: bellteam, body: { input_mode: "secret", title: "APIキーを入力してください", context: "BellTeamが使います。", source: { requester: "ベル", session_label: "BellTeam" }, ...extra } });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    return made.json as { id: string; status: string; version: number };
  };
  /** Every byte of every table (text and blobs), to prove a value is nowhere. */
  const dump = () => {
    const names = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name);
    return names.map((n) => JSON.stringify(db.prepare(`select * from ${n}`).all(), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v))).join("\n");
  };
  return { db, accounts, call, session, bellteam, userId, card, dump };
}

test("v0.56: BellTeam creates only secret cards; the card has no options and carries no value", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const made = await x.card();
  assert.equal(made.status, "pending");
  const view = await x.call("GET", `/v1/decisions/${made.id}`, { token: x.session });
  assert.equal(view.json.input_mode, "secret");
  assert.deepEqual(view.json.options, []);
  const plain = await x.call("POST", "/v1/decisions", { token: x.bellteam, body: { title: "t", context: "c", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], session_label: "s", client: "bellteam" } });
  assert.equal(plain.status, 403);
  assert.equal(plain.json.error.code, "forbidden");
  const withValue = await x.call("POST", "/v1/decisions", { token: x.bellteam, body: { input_mode: "secret", title: "t", secret: SECRET } });
  assert.equal(withValue.status, 400);
  assert.equal(JSON.stringify(withValue.json).includes(SECRET), false);
  assert.equal((await x.call("POST", "/v1/decisions", { token: x.session, body: { input_mode: "secret", title: "t" } })).status, 403); // a login session is not a client
  assert.equal(x.dump().includes(SECRET), false);
});

test("v0.56: submit seals the secret only in secret_handoffs; nothing else holds it; take is once and atomic", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const made = await x.card();
  const events: string[] = [];
  const answered = await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, headers: { "idempotency-key": "k-secret-1" }, body: { version: made.version, secret: SECRET } });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  assert.equal(answered.json.status, "answered");
  assert.equal(answered.json.answer.secret_submitted, true);
  assert.equal(JSON.stringify(answered.json).includes(SECRET), false);
  // the only row with the value is the sealed hand-over, and it is sealed
  const handoff = x.db.prepare("select ciphertext, expires_at from secret_handoffs where decision_id = ?").get(made.id) as { ciphertext: Uint8Array; expires_at: string };
  assert.ok(handoff);
  assert.equal(Buffer.from(handoff.ciphertext).includes(SECRET), false);
  const ttl = Date.parse(handoff.expires_at) - Date.now();
  assert.ok(ttl > 4 * 60_000 && ttl <= 5 * 60_000);
  const all = x.dump();
  assert.equal(all.includes(SECRET), false);
  for (const row of x.db.prepare("select data from events").all() as { data: string }[]) events.push(row.data);
  assert.ok(events.some((e) => e.includes(made.id)));
  const exported = await x.call("GET", "/v1/me/export", { token: x.session });
  assert.equal(JSON.stringify(exported.json).includes(SECRET), false);
  const replay = await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, headers: { "idempotency-key": "k-secret-1" }, body: { version: made.version, secret: SECRET } });
  assert.equal(JSON.stringify(replay.json).includes(SECRET), false);
  // another credential cannot take it; the creator takes it exactly once
  assert.equal((await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.session })).status, 403);
  const taken = await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.bellteam });
  assert.equal(taken.status, 200);
  assert.deepEqual(taken.json, { secret: SECRET });
  assert.equal(taken.res.headers.get("cache-control"), "no-store");
  assert.equal(x.db.prepare("select count(*) n from secret_handoffs").get()?.n, 0);
  assert.equal((await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.bellteam })).status, 410);
  assert.equal(x.dump().includes(SECRET), false);
});

test("v0.56: an expired hand-over is 410 gone and is pruned; a second answer is refused", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const made = await x.card();
  await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, body: { version: made.version, secret: SECRET } });
  x.db.prepare("update secret_handoffs set expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  const gone = await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.bellteam });
  assert.equal(gone.status, 410);
  assert.equal(gone.json.error.code, "gone");
  const second = await x.card();
  await x.call("POST", `/v1/decisions/${second.id}/answer`, { token: x.session, body: { version: second.version, secret: SECRET } });
  x.db.prepare("update secret_handoffs set expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
  new Decisions(x.db, new EventHub(x.db)).pruneSecrets();
  assert.equal(x.db.prepare("select count(*) n from secret_handoffs").get()?.n, 0);
  assert.equal((await x.call("POST", `/v1/decisions/${second.id}/answer`, { token: x.session, body: { version: second.version + 1, secret: SECRET } })).status, 409);
});

test("v0.56: cancel both ways (user cancels; BellTeam withdraws after answering in chat) closes the card, tells every device and drops the hand-over", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const a = await x.card();
  const cancelled = await x.call("POST", `/v1/decisions/${a.id}/answer`, { token: x.session, body: { version: a.version, secret_cancelled: true } });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.status, "cancelled");
  const b = await x.card({ title: "別のキー" });
  const before = (x.db.prepare("select count(*) n from events where type = 'decision.updated'").get() as { n: number }).n;
  const out = await x.call("POST", `/v1/decisions/${b.id}/cancel`, { token: x.bellteam, body: { reason: "submitted_externally" } });
  assert.equal(out.status, 200);
  assert.equal(out.json.status, "cancelled");
  assert.equal((x.db.prepare("select count(*) n from events where type = 'decision.updated'").get() as { n: number }).n, before + 1);
  // answered in the app, then answered in chat too: the hand-over goes, the card stays answered
  const c = await x.card({ title: "三つめ" });
  await x.call("POST", `/v1/decisions/${c.id}/answer`, { token: x.session, body: { version: c.version, secret: SECRET } });
  const late = await x.call("POST", `/v1/decisions/${c.id}/cancel`, { token: x.bellteam, body: { reason: "submitted_externally" } });
  assert.equal(late.status, 200);
  assert.equal(late.json.status, "answered");
  assert.equal(x.db.prepare("select count(*) n from secret_handoffs").get()?.n, 0);
  assert.equal((await x.call("POST", `/v1/decisions/${c.id}/cancel`, { token: x.session, body: {} })).status, 403);
});

test("v0.56: secret and option answers do not mix", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const made = await x.card();
  assert.equal((await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, body: { version: made.version, text: "abc" } })).status, 400);
  assert.equal((await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, body: { version: made.version, secret: SECRET, secret_cancelled: true } })).status, 400);
});

test("v0.56: the connector creates a secret card and takes the value through its own routes", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const { token } = await x.accounts.createConnection(x.userId, "pc", null, []);
  const made = await x.call("POST", "/connector/v1/decisions", { token, body: { input_mode: "secret", title: "パスワードを入力してください", context: "デプロイで使います。", session_label: "deploy", client: "claude-code" } });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  assert.equal(made.json.input_mode, "secret");
  assert.deepEqual(made.json.options, []);
  const id = made.json.decision_id as string;
  await x.call("POST", `/v1/decisions/${id}/answer`, { token: x.session, body: { version: made.json.version, secret: SECRET } });
  const seen = await x.call("GET", `/connector/v1/decisions/${id}`, { token });
  assert.equal(JSON.stringify(seen.json).includes(SECRET), false);
  assert.deepEqual((await x.call("POST", `/connector/v1/decisions/${id}/secret/take`, { token })).json, { secret: SECRET });
  assert.equal((await x.call("POST", `/connector/v1/decisions/${id}/secret/take`, { token })).status, 410);
  assert.equal(x.dump().includes(SECRET), false);
});

test("v0.56: POST /v1/decisions honors Idempotency-Key (same key replays, new or no key creates)", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const body = { input_mode: "secret", title: "APIキーを入力してください", source: { requester: "ベル" } };
  const post = (key?: string) => x.call("POST", "/v1/decisions", { token: x.bellteam, body, headers: key ? { "idempotency-key": key } : {} });
  const a = await post("abx-secret-r1-1");
  const again = await post("abx-secret-r1-1");
  assert.equal(a.status, 200);
  assert.deepEqual(again.json, a.json);
  const b = await post("abx-secret-r1-2");
  const c = await post();
  assert.notEqual(b.json.id, a.json.id);
  assert.notEqual(c.json.id, a.json.id);
  assert.notEqual(c.json.id, b.json.id);
  const n = (x.db.prepare("select count(*) n from decisions").get() as { n: number }).n;
  assert.equal(n, 3);
});

test("SEC-313: another account's BellTeam session cannot take or cancel a secret card by its id", async (t) => {
  const x = await setup();
  t.after(() => x.db.close());
  const other = x.accounts.createUser();
  const { session: otherBellteam } = await x.accounts.issueSession(other, "bt", "bellteam");
  const made = await x.card();
  const answered = await x.call("POST", `/v1/decisions/${made.id}/answer`, { token: x.session, headers: { "idempotency-key": "k-sec313" }, body: { version: made.version, secret: SECRET } });
  assert.equal(answered.status, 200, JSON.stringify(answered.json));
  const snapshot = () => JSON.stringify([x.db.prepare("select * from secret_handoffs").all(), x.db.prepare("select * from decisions where id = ?").all(made.id)]);
  const before = snapshot();
  for (const action of ["secret/take", "cancel"]) {
    const unknown = await x.call("POST", `/v1/decisions/K-ZZZZZZ/${action}`, { token: otherBellteam });
    const stolen = await x.call("POST", `/v1/decisions/${made.id}/${action}`, { token: otherBellteam });
    assert.equal(stolen.status, 404, action);
    assert.equal(stolen.json.error.code, "not_found");
    assert.deepEqual(stolen.json, unknown.json);
  }
  assert.equal(snapshot(), before);
  const taken = await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.bellteam });
  assert.deepEqual([taken.status, taken.json], [200, { secret: SECRET }]);
  assert.equal((await x.call("POST", `/v1/decisions/${made.id}/secret/take`, { token: x.bellteam })).status, 410);
});
