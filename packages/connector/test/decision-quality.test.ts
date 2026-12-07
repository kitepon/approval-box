import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDecisionQuality } from "../src/decision-quality.ts";
import { LocalBox } from "../src/local-box.ts";

test("F4 connector gate: LocalBox hard-blocks bad create/amend with validation_failed (no check_token) and soft-warns noun-phrase title", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-f4-"));
  try {
    const box = new LocalBox(join(dir, "box.json"));
    assert.throws(
      () => box.create({
        title: "packages/connector/src/mcp.ts を変更しますか？",
        context: "```ts\n1\n```",
        options: [{ id: "a", label: "はい" }, { id: "b", label: "キャンセル" }],
        session_label: "work",
        client: "codex",
      }),
      (err: { code?: string; body?: Record<string, unknown> }) => err.code === "validation_failed" && !err.body?.check_token,
    );

    const good = {
      title: "本番配備の件",
      context: "新しい版を本番へ反映します。",
      options: [{ id: "a", label: "このまま本番へ反映する" }, { id: "b", label: "今回は反映を見送る" }],
      session_label: "work",
      client: "codex",
    };
    let token = "";
    assert.throws(
      () => box.create(good),
      (err: { code?: string; message?: string; body?: Record<string, unknown> }) => {
        token = String(err.body?.check_token ?? "");
        return err.code === "confirm_required" && !!token && /名詞句のみ/.test(String(err.message));
      },
    );
    const rec = box.create({ ...good, check_token: token });
    assert.throws(
      () => box.amend(rec.id, { version: 1, note: "修正", changes: { title: "K-123456 を確認してください" } }),
      (err: { code?: string }) => err.code === "validation_failed",
    );
    assert.deepEqual(checkDecisionQuality(good), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
