import { test } from "node:test";
import assert from "node:assert/strict";
import { Accounts } from "../src/accounts.ts";
import { openDb } from "../src/db.ts";
import { Decisions } from "../src/decisions.ts";
import { EventHub } from "../src/events.ts";
import { createApp } from "../src/http.ts";

async function setup() {
  const db = openDb(":memory:");
  const events = new EventHub(db);
  const entitled = new Set<string>(); // 申請を出す試験の利用者は契約済み（課金の対象外）として扱う。契約の有無の試験は appstore/play/api の課金の試験で行う。
  const accounts = new Accounts(db, events, "store", entitled);
  const app = createApp({ db, accounts, decisions: new Decisions(db, events), events, publicUrl: "https://kb.test" });
  const userId = accounts.createUser();
  entitled.add(userId);
  const { session } = await accounts.issueSession(userId, "test");
  const call = async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await app.request(path, {
      method,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), "content-type": "application/json", ...opts.headers },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  /** 接続を作って申請する（1回目の確認の札を付けて出し直す）。 */
  const file = async (userId_: string, title: string, extra: Record<string, unknown> = {}) => {
    entitled.add(userId_);
    const { token } = await accounts.createConnection(userId_, `conn-${title}`, null, []);
    const body = { title, context: "試験用の背景説明です。", options: [{ id: "a", label: "このまま作業を進める" }, { id: "b", label: "今回は作業を見送る" }], session_label: "w", client: "claude-code", ...extra };
    const first = await call("POST", "/connector/v1/decisions", { token, body });
    const made = await call("POST", "/connector/v1/decisions", { token, body: { ...body, check_token: first.json.error.check_token } });
    assert.equal(made.status, 200);
    return { connectorToken: token, id: made.json.decision_id as string };
  };
  return { db, accounts, call, session, userId, file };
}

/** BellTeamが接続を始め、利用者が承認し、範囲付きsessionを受け取るまで。 */
async function connectBellTeam(ctx: Awaited<ReturnType<typeof setup>>, userSession = ctx.session) {
  const start = await ctx.call("POST", "/connector/v1/pairing", { body: { device_name: "自宅のBellTeam", client: "bellteam" } });
  assert.equal(start.status, 200);
  const lookup = await ctx.call("GET", `/v1/pairing/lookup?code=${start.json.code}`, { token: userSession });
  assert.equal(lookup.json.client, "bellteam");
  assert.equal(lookup.json.client_name, "BellTeam");
  const poll = () => ctx.call("GET", `/connector/v1/pairing/${start.json.pairing_id}`, { headers: { "x-poll-secret": start.json.poll_secret } });
  // 許す相手を表示できない版の画面（confirm_clientなし）からは承認できない。
  assert.equal((await ctx.call("POST", `/v1/pairing/${lookup.json.pairing_id}/claim`, { token: userSession, body: {} })).status, 409);
  const claim = await ctx.call("POST", `/v1/pairing/${lookup.json.pairing_id}/claim`, { token: userSession, body: { confirm_client: "bellteam" } });
  assert.equal(claim.status, 200);
  const got = await poll();
  assert.equal(got.json.status, "claimed");
  assert.match(got.json.session, /^kss_/);
  assert.equal((await poll()).json.status, "delivered");
  return { session: got.json.session as string, start };
}

test("BellTeamは接続を始め、利用者の承認で範囲付きsessionを一度だけ受け取る", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const { session, start } = await connectBellTeam(ctx);
  const ahead = Date.parse(start.json.expires_at) - Date.now();
  assert.ok(ahead > 14 * 60_000 && ahead < 16 * 60_000);
  assert.equal((await ctx.call("GET", "/v1/me", { token: session })).status, 200);
  const bad = await ctx.call("POST", "/connector/v1/pairing", { body: { device_name: "x", client: "unknown" } });
  assert.equal(bad.status, 400);
  // 断ると、受け取る側にはrejectedが返り、sessionは作られない。
  const other = await ctx.call("POST", "/connector/v1/pairing", { body: { device_name: "別のBellTeam", client: "bellteam" } });
  await ctx.call("POST", `/v1/pairing/${other.json.pairing_id}/reject`, { token: ctx.session });
  const refused = await ctx.call("GET", `/connector/v1/pairing/${other.json.pairing_id}`, { headers: { "x-poll-secret": other.json.poll_secret } });
  assert.equal(refused.json.status, "rejected");
  assert.equal(ctx.db.prepare("select count(*) n from sessions where client = 'bellteam'").get()?.n, 1);
});

test("範囲付きsessionは別の接続から出た申請も含め全部読め、アプリと同じ形で答えられる", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const a = await ctx.file(ctx.userId, "A", { requester: "ナユタ", requester_bot_id: "bot-4366a50b" });
  const b = await ctx.file(ctx.userId, "B", { requester: "外のAI" });
  const { session } = await connectBellTeam(ctx);
  const list = await ctx.call("GET", "/v1/decisions?status=pending,held,answered,cancelled", { token: session });
  assert.deepEqual(list.json.items.map((d: { id: string }) => d.id).sort(), [a.id, b.id].sort());
  const one = await ctx.call("GET", `/v1/decisions/${a.id}`, { token: session });
  assert.equal(one.json.source.requester_bot_id, "bot-4366a50b");
  assert.equal((await ctx.call("GET", `/v1/decisions/${b.id}`, { token: session })).json.source.requester_bot_id, undefined);
  assert.equal((await ctx.call("POST", `/v1/decisions/${a.id}/hold`, { token: session, headers: { "idempotency-key": "k-hold-1" } })).json.status, "held");
  assert.equal((await ctx.call("POST", `/v1/decisions/${a.id}/unhold`, { token: session, headers: { "idempotency-key": "k-hold-2" } })).json.status, "pending");
  const answered = await ctx.call("POST", `/v1/decisions/${a.id}/answer`, { token: session, body: { option_id: "a", version: one.json.version + 2 }, headers: { "idempotency-key": "k-ans-1" } });
  assert.equal(answered.status, 200);
  assert.equal(answered.json.history.at(-1).by, "user");
});

test("範囲付きsessionは許可表の外を403で断り、接続token（kbt_）とは相互に通らない", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const d = await ctx.file(ctx.userId, "A");
  const { session } = await connectBellTeam(ctx);
  const me = await ctx.call("GET", "/v1/me", { token: session });
  assert.equal(me.json.plan, "active");
  const denied: [string, string][] = [
    ["GET", "/v1/connections"], ["DELETE", "/v1/connections/x"], ["POST", "/v1/tokens"], ["POST", "/v1/pairing/x/claim"], ["GET", "/v1/pairing/lookup?code=ABCDEFGH"],
    ["DELETE", "/v1/decisions?status=answered,cancelled"], ["DELETE", "/v1/me"], ["PATCH", "/v1/me/settings"], ["GET", "/v1/me/settings"], ["POST", "/v1/devices"],
    ["POST", `/v1/decisions/${d.id}/attachments?name=a.png`], ["POST", "/v1/auth/logout"], ["GET", "/v1/decisions/"],
  ];
  for (const [method, path] of denied) {
    const res = await ctx.call(method, path, { token: session, body: method === "GET" || method === "DELETE" ? undefined : {} });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.json.error.code, "forbidden");
  }
  assert.equal((await ctx.call("GET", "/v1/me", { token: session })).status, 200); // 403は止めただけで、sessionは生きている
  assert.equal((await ctx.call("GET", "/v1/decisions", { token: d.connectorToken })).status, 401);
  assert.equal((await ctx.call("GET", "/connector/v1/connection", { token: session })).status, 401);
});

test("利用者は接続の一覧からBellTeamを外せ、外した後は読めず、使い続ける限り期限は延びる", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const { session } = await connectBellTeam(ctx);
  const listed = (await ctx.call("GET", "/v1/connections", { token: ctx.session })).json as { id: string; kind: string; label: string }[];
  const entry = listed.find((c) => c.kind === "client")!;
  assert.equal(entry.label, "BellTeam");
  // 期限が近づいたsessionは、使うと90日へ延びる。
  ctx.db.prepare("update sessions set expires_at = ? where client = 'bellteam'").run(new Date(Date.now() + 40 * 86400_000).toISOString());
  await ctx.call("GET", "/v1/me", { token: session });
  const renewed = Date.parse(ctx.db.prepare("select expires_at from sessions where client = 'bellteam'").get()!.expires_at as string) - Date.now();
  assert.ok(renewed > 89 * 86400_000);
  assert.equal(ctx.accounts.clientSessionActive(entry.id), true);
  assert.equal((await ctx.call("DELETE", `/v1/connections/${entry.id}`, { token: ctx.session })).status, 200);
  assert.equal(ctx.accounts.clientSessionActive(entry.id), false);
  assert.equal((await ctx.call("GET", "/v1/me", { token: session })).status, 401);
  assert.equal((await ctx.call("DELETE", `/v1/connections/${entry.id}`, { token: ctx.session })).status, 404);
});

test("範囲付きsessionは承認した利用者の申請だけを見せ、アカウント削除で消える", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const other = ctx.accounts.createUser();
  const theirs = await ctx.file(other, "他人の申請");
  await ctx.file(ctx.userId, "自分の申請");
  const { session } = await connectBellTeam(ctx);
  const list = await ctx.call("GET", "/v1/decisions?status=pending", { token: session });
  assert.deepEqual(list.json.items.map((d: { title: string }) => d.title), ["自分の申請"]);
  assert.equal((await ctx.call("GET", `/v1/decisions/${theirs.id}`, { token: session })).status, 404);
  assert.equal((await ctx.call("DELETE", "/v1/me", { token: ctx.session })).status, 200);
  assert.equal(ctx.db.prepare("select count(*) n from sessions where client is not null").get()?.n, 0);
});

test("requester_bot_idはBot ID形式だけ受け付ける", async (t) => {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const { token } = await ctx.accounts.createConnection(ctx.userId, "c", null, []);
  const bad = await ctx.call("POST", "/connector/v1/decisions", { token, body: { title: "T", context: "試験用の背景説明です。", options: [{ id: "a", label: "このまま作業を進める" }, { id: "b", label: "今回は作業を見送る" }], session_label: "w", client: "codex", requester_bot_id: "not a bot" } });
  assert.equal(bad.status, 400);
});

/** One delivery per answer (docs/architecture/answer-delivery-once.md). */
async function carrySetup(t: { after(fn: () => void): void }, { bellteam = true } = {}) {
  const ctx = await setup();
  t.after(() => ctx.db.close());
  const session = bellteam ? (await connectBellTeam(ctx)).session : undefined;
  const answered = async (title: string, extra: Record<string, unknown> = { requester_bot_id: "bot-1", route: { channel_id: "ch", harness: "claude-code" } }) => {
    const made = await ctx.file(ctx.userId, title, extra);
    const res = await ctx.call("POST", `/v1/decisions/${made.id}/answer`, { token: ctx.session, body: { option_id: "a", version: 1 } });
    assert.equal(res.status, 200);
    return made;
  };
  const carry = (id: string, state: string, token = session) => ctx.call("POST", `/v1/decisions/${id}/carry`, { token, body: { state } });
  const deliveries = async (token: string) => (await ctx.call("GET", "/connector/v1/deliveries", { token })).json.items.map((d: { decision_id: string }) => d.decision_id) as string[];
  const delivery = (id: string) => ctx.db.prepare("select delivery, ai_seen_at from decisions where id = ?").get(id) as { delivery: string; ai_seen_at: string | null };
  /** Moves the answer and the claim into the past. */
  const later = (id: string) => ctx.db.prepare("update decisions set decided_at = ?, carry_claimed_at = iif(carry_claimed_at is null, null, ?) where id = ?")
    .run(new Date(Date.now() - 61_000).toISOString(), new Date(Date.now() - 61_000).toISOString(), id);
  return { ...ctx, bellteam: session!, answered, carry, deliveries, delivery, later };
}

test("carry: BellTeam claims and delivers, the connector gets nothing and the content stays for the AI", async (t) => {
  const x = await carrySetup(t);
  const a = await x.answered("A");
  assert.deepEqual(await x.deliveries(a.connectorToken), []);
  assert.equal((await x.carry(a.id, "delivered")).json.error.reason, "not_available"); // never claimed
  assert.equal((await x.carry(a.id, "claim")).status, 200);
  const second = await x.carry(a.id, "claim");
  assert.deepEqual([second.status, second.json.error.code, second.json.error.reason], [409, "conflict", "claimed"]);
  assert.deepEqual(await x.deliveries(a.connectorToken), []);
  assert.equal((await x.carry(a.id, "delivered")).status, 200);
  assert.equal((await x.carry(a.id, "delivered")).status, 200);
  assert.deepEqual({ ...x.delivery(a.id) }, { delivery: "delivered", ai_seen_at: null });
  assert.equal((await x.carry(a.id, "claim")).json.error.reason, "not_available");
  const read = await x.call("GET", `/connector/v1/decisions/${a.id}`, { token: a.connectorToken });
  assert.ok(read.json.answer);
  assert.ok(x.delivery(a.id).ai_seen_at);
});

test("carry: an unclaimed or lapsed answer goes to whoever comes first, and a handed one is never held again", async (t) => {
  const x = await carrySetup(t);
  // Both sides down for more than 60 s and only BellTeam returns.
  const a = await x.answered("A");
  x.later(a.id);
  assert.equal((await x.carry(a.id, "claim")).status, 200);
  // The reply to a claim is lost: after the claim lapses the connector takes it, and a late failure changes nothing.
  x.later(a.id);
  assert.deepEqual(await x.deliveries(a.connectorToken), [a.id]);
  assert.equal((await x.carry(a.id, "claim")).json.error.reason, "claimed"); // handed, not reported yet
  assert.equal((await x.carry(a.id, "failed")).status, 200);
  assert.deepEqual(await x.deliveries(a.connectorToken), [a.id]);
  // A late delivered from the claimer still counts.
  assert.equal((await x.carry(a.id, "delivered")).json.delivery, "delivered");
  // The bellteam session ends and returns after the hand-over: the answer stays in the connector's list.
  const b = await x.answered("B");
  x.db.prepare("update sessions set expires_at = '2000-01-01' where client = 'bellteam'").run();
  assert.deepEqual(await x.deliveries(b.connectorToken), [b.id]);
  x.db.prepare("update sessions set expires_at = '2999-01-01' where client = 'bellteam'").run();
  assert.deepEqual(await x.deliveries(b.connectorToken), [b.id]);
});

test("carry: a failure releases the answer at once; without a route it becomes unknown", async (t) => {
  const x = await carrySetup(t);
  const a = await x.answered("A");
  await x.carry(a.id, "claim");
  assert.equal((await x.carry(a.id, "failed")).status, 200);
  assert.deepEqual(await x.deliveries(a.connectorToken), [a.id]);
  assert.equal((await x.carry(a.id, "claim")).json.error.reason, "not_available");
  const b = await x.answered("B", { requester_bot_id: "bot-1" });
  assert.equal((await x.carry(b.id, "claim")).status, 200);
  assert.equal((await x.carry(b.id, "failed")).json.delivery, "unknown");
});

test("carry: setup test, secret entry, a request without a member, other credentials and an account without BellTeam", async (t) => {
  const x = await carrySetup(t);
  const { token } = await x.accounts.createConnection(x.userId, "setup", null, []);
  const route = { channel_id: "ch", harness: "claude-code" };
  const setupTest = await x.call("POST", "/connector/v1/setup-test", { token, body: { client: "claude-code", session_label: "w", route } });
  await x.call("POST", `/v1/decisions/${setupTest.json.decision_id}/answer`, { token: x.session, body: { option_id: setupTest.json.options[0].id, version: 1 } });
  const secret = await x.call("POST", "/connector/v1/decisions", { token, body: { input_mode: "secret", title: "パスワードを入力してください", context: "デプロイで使います。", session_label: "deploy", client: "claude-code", requester_bot_id: "bot-1", route } });
  const secretId = secret.json.decision_id ?? (await x.call("POST", "/connector/v1/decisions", { token, body: { input_mode: "secret", title: "パスワードを入力してください", context: "デプロイで使います。", session_label: "deploy", client: "claude-code", requester_bot_id: "bot-1", route, check_token: secret.json.error.check_token } })).json.decision_id;
  assert.equal((await x.call("POST", `/v1/decisions/${secretId}/answer`, { token: x.session, body: { secret: "s3cret", version: 1 } })).status, 200);
  assert.deepEqual((await x.deliveries(token)).sort(), [setupTest.json.decision_id, secretId].sort());
  for (const id of [setupTest.json.decision_id, secretId]) assert.equal((await x.carry(id, "claim")).json.error.reason, "not_available");
  const outside = await x.answered("outside", { route });
  assert.deepEqual(await x.deliveries(outside.connectorToken), [outside.id]);
  assert.equal((await x.carry(outside.id, "claim")).json.error.reason, "not_available");
  assert.equal((await x.carry(outside.id, "claim", x.session)).status, 403);
  assert.equal((await x.carry("K-0", "claim")).status, 404);

  const alone = await carrySetup(t, { bellteam: false });
  const a = await alone.answered("A");
  assert.deepEqual(await alone.deliveries(a.connectorToken), [a.id]);
});

test("daemon pre-wake check (?purpose=wake) reads the decision without setting ai_seen_at, while get_decision sets it", async (t) => {
  const x = await carrySetup(t, { bellteam: false });
  const a = await x.answered("WakeCheck");
  const deliveries = await x.call("GET", "/connector/v1/deliveries", { token: a.connectorToken });
  assert.equal(deliveries.json.items.length, 1);
  const failed = await x.call("POST", `/connector/v1/deliveries/${a.id}`, { token: a.connectorToken, body: { state: "failed", detail: "申請を出したAIの会話が終わっています" } });
  assert.equal(failed.status, 200);
  assert.deepEqual({ ...x.delivery(a.id) }, { delivery: "unknown", ai_seen_at: null });

  const wakeView = await x.call("GET", `/connector/v1/decisions/${a.id}?purpose=wake`, { token: a.connectorToken });
  assert.equal(wakeView.status, 200);
  assert.equal(wakeView.json.status, "answered");
  assert.equal(wakeView.json.delivery, "unknown");
  assert.equal(x.delivery(a.id).ai_seen_at, null, "daemon wake inspection must not mark the answer as seen by AI");

  const aiGet = await x.call("GET", `/connector/v1/decisions/${a.id}`, { token: a.connectorToken });
  assert.equal(aiGet.status, 200);
  assert.ok(x.delivery(a.id).ai_seen_at, "direct AI read marks ai_seen_at");
});

test("carry: an answer the connector gave up returns to BellTeam once", async (t) => {
  const x = await carrySetup(t);
  /** Extension away for over 60 s: the connector is handed the answer and reports. */
  const handed = async (title: string, state: string, released?: boolean) => {
    const made = await x.answered(title);
    x.later(made.id);
    assert.deepEqual(await x.deliveries(made.connectorToken), [made.id]);
    const report = async () => assert.equal((await x.call("POST", `/connector/v1/deliveries/${made.id}`, { token: made.connectorToken, body: { state, ...(released ? { released } : {}) } })).status, 200);
    return { ...made, report };
  };
  const reason = async (id: string) => (await x.carry(id, "claim")).json.error.reason;

  const a = await handed("A", "failed", true);
  assert.equal(await reason(a.id), "claimed");
  await a.report();
  assert.equal((await x.carry(a.id, "claim")).status, 200);
  assert.equal(await reason(a.id), "claimed");
  assert.deepEqual(await x.deliveries(a.connectorToken), []);
  assert.equal((await x.carry(a.id, "delivered")).json.delivery, "delivered");
  assert.deepEqual({ ...x.delivery(a.id) }, { delivery: "delivered", ai_seen_at: null });
  assert.equal(await reason(a.id), "not_available");

  // The connector wakes the Bot itself (no released), or does not know: BellTeam gets nothing.
  for (const [title, state, released] of [["B", "failed", false], ["C", "unknown", true]] as const) {
    const made = await handed(title, state, released);
    await made.report();
    assert.equal(await reason(made.id), "not_available");
  }

  const d = await handed("D", "failed", true);
  await d.report();
  assert.equal((await x.carry(d.id, "claim")).status, 200);
  assert.equal((await x.carry(d.id, "failed")).json.delivery, "unknown");
  assert.equal(await reason(d.id), "not_available");

  const e = await handed("E", "failed", true);
  await e.report();
  await x.call("GET", `/connector/v1/decisions/${e.id}`, { token: e.connectorToken });
  assert.equal(await reason(e.id), "not_available");

  // BellTeam failed first, then the connector gave up: BellTeam does not try again.
  const f = await x.answered("F");
  await x.carry(f.id, "claim");
  await x.carry(f.id, "failed");
  assert.deepEqual(await x.deliveries(f.connectorToken), [f.id]);
  assert.equal(await reason(f.id), "not_available");
  await x.call("POST", `/connector/v1/deliveries/${f.id}`, { token: f.connectorToken, body: { state: "failed", released: true } });
  assert.equal(await reason(f.id), "not_available");
});
