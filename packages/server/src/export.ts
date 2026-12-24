// 自分のアカウントに保存している全てを1つのJSONにして渡す（GET /v1/me/export）。形は docs/architecture/login-pass.md「写し」。
// 他のアカウントの値・秘密（接続トークンのハッシュ・通知の宛先・確認コード）は入れない。
import type { Accounts } from "./accounts.ts";
import { type Attachments, attachmentMeta } from "./attachments.ts";
import { ApiError } from "./errors.ts";
import { type Db, all, get } from "./db.ts";
import type { Decisions } from "./decisions.ts";
import { now } from "./ids.ts";

/** 添付は1つずつ読んで流す。全部を1つの文字列にすると、大きいアカウントでサーバーが止まり、文字列の上限でも失敗する。 */
export async function exportAccount(s: { db: Db; accounts: Accounts; decisions: Decisions; attachments?: Attachments }, userId: string): Promise<ReadableStream<Uint8Array>> {
  const { db } = s;
  const account = get<Record<string, unknown>>(db, "select id as user_id, created_at, setup_verified_at, retention_days, plan, plan_expires_at, store from users where id = ?", userId)!;
  const decisions = await Promise.all(all<{ id: string }>(db, "select id from decisions where user_id = ? order by created_at, id", userId).map((d) => s.decisions.view(s.decisions.forUser(userId, d.id))));
  // 答えに結ぶ前の下書きも、保存しているものなので入れる。ファイルが無い行は中身を null にして、行は残す。
  // 名前は先に開く（流している間に申請が消えても、行の情報は残る）。
  const rows = await Promise.all(all<{ id: string; user_id: string; decision_id: string; purpose: string; name: string | Uint8Array; content_type: string; kind: "image" | "document"; size: number; sha256: string; created_at: string; sealed_set: string | null }>(db,
    "select id, user_id, decision_id, purpose, name, content_type, kind, size, sha256, created_at, sealed_set from attachments where user_id = ? order by decision_id, created_at, id", userId).map(async (row) => {
    const { name } = await attachmentMeta(db, row);
    return { id: row.id, decision_id: row.decision_id, purpose: row.purpose, name, content_type: row.content_type, kind: row.kind, size: row.size, sha256: row.sha256, created_at: row.created_at };
  }));
  const head = { format: "approval-box-export.v1", exported_at: now(), account, decisions };
  const tail = {
    connections: await s.accounts.connections(userId),
    devices: all(db, "select id, platform, locale, created_at, updated_at from devices where user_id = ? order by created_at", userId),
    setup_checks: all(db, "select connection_id, client, os, status, decision_id, passed_at, tested_at, failed_step, detail from setup_checks where user_id = ? order by client", userId),
  };
  async function* parts() {
    yield `${JSON.stringify(head).slice(0, -1)},"attachments":[`;
    for (const [i, row] of rows.entries()) {
      await new Promise((r) => setImmediate(r)); // 添付の間に、他の要求を進める
      let data: Buffer | undefined;
      try { data = (await s.attachments?.readForUser(userId, row.decision_id, row.id))?.data; } catch (error) {
        if (error instanceof ApiError && error.code === "store_unavailable") throw error; // ファイルが無い時だけ null
      }
      yield `${i ? "," : ""}${JSON.stringify(row).slice(0, -1)},"data_base64":`;
      if (data) { yield '"'; yield data.toString("base64"); yield '"}'; } // base64 はエスケープが要らない
      else yield "null}";
    }
    yield `],${JSON.stringify(tail).slice(1)}`;
  }
  const source = parts();
  const encoder = new TextEncoder();
  // 途中の失敗は流れのエラーにする。応答は終わりの印が無いまま切れ、受け取る側は失敗と分かる。
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await source.next();
        if (done) controller.close(); else controller.enqueue(encoder.encode(value));
      } catch (error) { console.error(error); controller.error(error); }
    },
    async cancel() { await source.return(); },
  });
}
