import assert from "node:assert/strict";
import test from "node:test";
import { checkDecisionQuality, titleClarityWarning } from "../src/decision-quality.ts";
import { createSchema } from "../src/decisions.ts";
import { startTestServer } from "./helpers.ts";

const VALID_OPTS = [
  { id: "a", label: "このまま本番へ反映する" },
  { id: "b", label: "今回は反映を見送る" },
];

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

  // Harmless slashes, versions, and URLs are allowed
  assert.deepEqual(
    checkDecisionQuality({
      title: "iOS/Mac 0.2.7 の公開を進めてよいですか？",
      context: "詳細は https://approval-box.kitepon.dev/privacy.html を参照してください。",
      options: VALID_OPTS,
    }),
    [],
  );

  // Soft warning only for noun-phrase titles
  assert.ok(titleClarityWarning("本番配備の件").length > 0);
  assert.equal(titleClarityWarning("本番へ配備してよいですか？"), "");
  assert.equal(titleClarityWarning("Should we deploy v0.2.7 now?"), "");
});

test("F4 server gate: returns HTTP 400 validation_failed without check_token, soft-warns noun-phrase title, and blocks bad amend", async (t) => {
  const ctx = await startTestServer();
  t.after(() => ctx.close());
  const { token } = await ctx.connect();

  // Schema rejects omitted context
  assert.equal(createSchema.safeParse({
    title: "公開してよいですか？",
    options: VALID_OPTS,
    session_label: "test",
    client: "codex",
  }).success, false);

  // Hard-block returns 400 validation_failed and NO check_token
  const bad = await ctx.call("POST", "/connector/v1/decisions", {
    token,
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

  // Noun-phrase title passes hard gate with soft warning in confirm_required + check_token
  const goodBody = {
    title: "本番配備の件",
    context: "新しい版を本番サーバーへ反映します。停止は10秒以内です。",
    options: VALID_OPTS,
    session_label: "test",
    client: "codex",
  };
  const first = await ctx.call("POST", "/connector/v1/decisions", { token, body: goodBody });
  assert.equal(first.status, 409);
  assert.equal(first.json.error.code, "confirm_required");
  assert.ok(first.json.error.check_token);
  assert.match(first.json.error.message, /名詞句のみ/);

  const created = await ctx.call("POST", "/connector/v1/decisions", {
    token,
    body: { ...goodBody, check_token: first.json.error.check_token },
  });
  assert.equal(created.status, 200);

  // Amend also enforces hard gate
  const badAmend = await ctx.call("POST", `/connector/v1/decisions/${created.json.decision_id}/amend`, {
    token,
    body: { version: 1, note: "文言修正", changes: { options: [{ id: "a", label: "はい" }, { id: "b", label: "いいえ" }] } },
  });
  assert.equal(badAmend.status, 400);
  assert.equal(badAmend.json.error.code, "validation_failed");
});
