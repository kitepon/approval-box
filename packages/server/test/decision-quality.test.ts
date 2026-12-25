import assert from "node:assert/strict";
import test from "node:test";
import { Accounts } from "../src/accounts.ts";
import { openDb } from "../src/db.ts";
import { checkDecisionQuality, titleClarityWarning } from "../src/decision-quality.ts";
import { createSchema, Decisions } from "../src/decisions.ts";
import { EventHub } from "../src/events.ts";
import { createApp } from "../src/http.ts";

const VALID_OPTS = [
  { id: "a", label: "このまま本番へ反映する" },
  { id: "b", label: "今回は反映を見送る" },
];

async function setup() {
  const db = openDb(":memory:");
  const events = new EventHub(db);
  const entitled = new Set<string>();
  const accounts = new Accounts(db, events, "store", entitled);
  const decisions = new Decisions(db, events);
  const app = createApp({ db, accounts, decisions, events, publicUrl: "https://kb.test" });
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
  const issued = await call("POST", "/v1/tokens", { token: session, body: { label: "f4-test" } });
  const token = issued.json.token as string;
  db.exec("update connections set mcp_legacy = 1"); // a connection made before OAuth
  return { app, call, token };
}

test("F4 quality gate: hard-blocks empty context, code/log lead, internal IDs/paths, and vague/short options", () => {
  assert.ok(checkDecisionQuality({ title: "本番へ反映してよいですか？", context: "   ", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "本番へ反映してよいですか？", context: "```ts\nconst x = 1;\n```", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "本番へ反映してよいですか？", context: "2026-12-07T07:00:00Z ERROR boom", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "K-ABC123 を反映してよいですか？", context: "説明です。", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "packages/server/src/decisions.ts を変更しますか？", context: "説明です。", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "/srv/bellteam/bots/foo を消しますか？", context: "説明です。", options: VALID_OPTS }).length > 0);
  assert.ok(checkDecisionQuality({ title: "bot-4366a50b の設定を変えますか？", context: "説明です。", options: VALID_OPTS }).length > 0);

  for (const bad of ["はい", "いいえ", "OK", "Yes", "No", "進める", "見送る", "キャンセル", "承認する", "却下する", "許可する", "拒否する"]) {
    const issues = checkDecisionQuality({
      title: "本番へ反映してよいですか？",
      context: "新しい版を本番サーバーへ反映します。",
      options: [{ id: "a", label: bad }, { id: "b", label: "今回は反映を見送る" }],
    });
    assert.ok(issues.length > 0, `expected "${bad}" to be rejected`);
  }

  assert.deepEqual(
    checkDecisionQuality({
      title: "iOS/Mac 0.2.7 の公開を進めてよいですか？",
      context: "詳細は https://approval-box.kitepon.dev/privacy.html を参照してください。",
      options: VALID_OPTS,
    }),
    [],
  );

  assert.ok(titleClarityWarning("本番配備の件").length > 0);
  assert.equal(titleClarityWarning("本番へ配備してよいですか？"), "");
  assert.equal(titleClarityWarning("Should we deploy v0.2.7 now?"), "");
});

test("F4 server gate: HTTP 400 validation_failed without check_token, blocks check_token retry smuggling, amend, and remote-mcp", async () => {
  const ctx = await setup();

  assert.equal(createSchema.safeParse({
    title: "公開してよいですか？",
    options: VALID_OPTS,
    session_label: "test",
    client: "codex",
  }).success, false);

  const bad = await ctx.call("POST", "/connector/v1/decisions", {
    token: ctx.token,
    body: {
      title: "K-999AAA を進めてよいですか？",
      context: "```json\n{}\n```",
      options: [{ id: "a", label: "承認する" }, { id: "b", label: "キャンセル" }],
      session_label: "test",
      client: "codex",
    },
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "validation_failed");
  assert.equal(bad.json.error.check_token, undefined);
  assert.ok(Array.isArray(bad.json.error.issues) && bad.json.error.issues.length >= 3);

  const goodBody = {
    title: "本番配備の件",
    context: "新しい版を本番サーバーへ反映します。停止は10秒以内です。",
    options: VALID_OPTS,
    session_label: "test",
    client: "codex",
  };
  const first = await ctx.call("POST", "/connector/v1/decisions", { token: ctx.token, body: goodBody });
  assert.equal(first.status, 409);
  assert.equal(first.json.error.code, "confirm_required");
  assert.ok(first.json.error.check_token);
  assert.match(first.json.error.message, /名詞句のみ/);

  // Retrying with a valid check_token but bad payload must still be hard-blocked (no bypass)
  const smuggled = await ctx.call("POST", "/connector/v1/decisions", {
    token: ctx.token,
    body: {
      ...goodBody,
      options: [{ id: "a", label: "承認する" }, { id: "b", label: "却下する" }],
      check_token: first.json.error.check_token,
    },
  });
  assert.equal(smuggled.status, 400);
  assert.equal(smuggled.json.error.code, "validation_failed");
  assert.equal(smuggled.json.error.check_token, undefined);

  const created = await ctx.call("POST", "/connector/v1/decisions", {
    token: ctx.token,
    body: { ...goodBody, check_token: first.json.error.check_token },
  });
  assert.equal(created.status, 200);

  // Amend also enforces hard gate
  const badAmend = await ctx.call("POST", `/connector/v1/decisions/${created.json.decision_id}/amend`, {
    token: ctx.token,
    body: { version: 1, note: "文言修正", changes: { options: [{ id: "a", label: "はい" }, { id: "b", label: "いいえ" }] } },
  });
  assert.equal(badAmend.status, 400);
  assert.equal(badAmend.json.error.code, "validation_failed");

  // Remote MCP (/mcp) path also enforces hard gate on request_decision and amend_decision
  const mcpCall = async (name: string, args: Record<string, unknown>) => {
    const res = await ctx.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${ctx.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await res.text();
    const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(dataLine ? dataLine.slice(6) : text);
  };
  const mcpBadCreate = await mcpCall("request_decision", {
    title: "K-123456 を進めてよいですか？",
    context: "説明です。",
    options: [{ id: "a", label: "許可する" }, { id: "b", label: "拒否する" }],
    session_label: "remote-mcp-test",
  });
  assert.equal(mcpBadCreate.result?.isError, true);
  assert.equal(mcpBadCreate.result?.structuredContent?.error?.code, "validation_failed");
  assert.equal(mcpBadCreate.result?.structuredContent?.error?.check_token, undefined);
  assert.equal(mcpBadCreate.result?.structuredContent?.check_token, undefined);

  const mcpBadAmend = await mcpCall("amend_decision", {
    decision_id: created.json.decision_id,
    version: 1,
    note: "修正",
    changes: { context: "```sh\nrm -rf\n```" },
  });
  assert.equal(mcpBadAmend.result?.isError, true);
  assert.equal(mcpBadAmend.result?.structuredContent?.error?.code, "validation_failed");
});
