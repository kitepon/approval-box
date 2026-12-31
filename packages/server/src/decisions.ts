import { z } from "zod";
import { pruneRevokedConnections } from "./accounts.ts";
import { type Attachment, MAX_ANSWER_BYTES, MAX_PER_ANSWER, attachmentMeta, formatBytes } from "./attachments.ts";
import { type Db, all, get, run, tx } from "./db.ts";
import { PURGE_CAP_MS, isOperationalDeliveryDetail, vaultOf } from "./seal.ts";
import { checkDecisionQuality, formatQualityRejection, titleClarityWarning } from "./decision-quality.ts";
import { ApiError, fixedErrorTranslation } from "./errors.ts";
import type { Locale } from "./locales.ts";
import type { EventHub } from "./events.ts";
import { decisionId, hash, normalizeTitle, now, secret, testCode, uuid } from "./ids.ts";

export const URGENCIES = ["low", "normal", "high"] as const;
export const AMEND_FIELDS = ["title", "context", "options", "recommendation", "urgency", "deadline", "request_attachment_ids"] as const;
const OPEN = ["pending", "held"];
/** サーバーが自分で答えを届ける道（GrokBotなど、call-bridge の通話で届ける）。 */
export const SERVER_HARNESS = "callbridge";
const CREATE_LIMIT_PER_HOUR = 60;
const AMEND_LIMIT = 20;
const DAY_MS = 86400_000;
/** A tombstone (id and state, no content) stays this long after its content went. */
export const TOMBSTONE_MS = 30 * DAY_MS;
/** The content columns of decisions, each sealed with context "<id>|<column>". */
const CONTENT = ["title", "context", "options", "recommendation", "answer", "delivery_text", "cancel_reason", "distinct_reason"] as const;
const META_SEALED = ["session_label", "requester", "requester_bot_id", "client", "delivery_detail"] as const;
/** How long BellTeam's claim lives, and how long the connector stays silent for it. */
const CARRY_MS = 60_000;
type Content = Record<(typeof CONTENT)[number], string | null>;
const REMOVED_FOR_AI = "この申請はすでに決まり、中身はサーバーから消えています（AIと端末へ届いた後か、決まってから7日で消えます）。";

export type Option = { id: string; label: string };
export type Route = { channel_id: string; harness: string };
export type Answer = { option_id?: string; text?: string; attachments?: Attachment[]; secret_submitted?: true; answered_at: string };
/** How long a submitted secret waits for its creator to take it (api.md v0.56). */
const SECRET_TTL_MS = 5 * 60_000;

/** A decisions row as stored: content and sealed metadata columns hold sealed blobs (text only before the migration or for test client / operational delivery_detail). */
type Stored = Omit<Row, (typeof CONTENT)[number] | (typeof META_SEALED)[number]> & { [K in (typeof CONTENT)[number] | (typeof META_SEALED)[number]]: string | Uint8Array | null };
/** A row with its content opened (in memory only, for one response), its history notes and request attachments. */
type Row = {
  id: string; user_id: string; connection_id: string | null; route: string | null;
  content_state: string; sealed_set: string | null; decided_at: string | null; purge_by: string | null; ai_seen_at: string | null; purged_at: string | null;
  title: string; context: string; options: string; recommendation: string | null;
  urgency: string; deadline: string | null; client: string; session_label: string; requester: string | null; requester_bot_id: string | null; via: string; test: number;
  status: string; answer: string | null; delivery: string | null; delivery_id: string | null; delivery_detail: string | null; delivery_text: string | null;
  carry_claimed_at: string | null; carry_failed: number; handed_at: string | null;
  input_mode: string; resume_phrase: string; cancel_reason: string | null; distinct_reason: string | null; amend_count: number;
  created_at: string; updated_at: string; version: number;
};
type HistoryRow = { decision_id: string; at: string; kind: string; by: string; note: string | null; fields: string | null };
type Plain = Row & { purged: boolean; historyRows: HistoryRow[]; requestAttachmentList: Attachment[]; connectionLabel?: string };

export type Connection = { id: string; user_id: string; label: string; os: string | null };

export const optionSchema = z.object({ id: z.string().trim().min(1).max(40), label: z.string().trim().min(1).max(200) });
const optionsSchema = z.array(optionSchema).min(2).max(6).refine((options) => new Set(options.map((o) => o.id)).size === options.length, "選択肢のidが重なっています");

const requestIds = z.array(z.string().min(1).max(100)).max(MAX_PER_ANSWER);

export const createSchema = z.object({
  title: z.string().trim().min(1).max(120),
  context: z.string().trim().min(1, "背景（context）が空です。先頭1〜2文で『何を決めたいか・結論と影響』を平易な言葉で書いてください。").max(20000),
  options: optionsSchema,
  recommendation: z.string().optional(),
  urgency: z.enum(URGENCIES).default("normal"),
  deadline: z.iso.datetime({ offset: true }).optional(),
  session_label: z.string().trim().min(1).max(200),
  /** 申請するAI自身の名前（自己申告）。0.1.25までのコネクタは送らない。 */
  requester: z.string().trim().min(1).max(60).optional(),
  /** BellTeamの席から出た申請のBot ID（自己申告・表示用。認証ではない）。 */
  requester_bot_id: z.string().regex(/^bot-[a-z0-9]+$/).max(64).optional(),
  client: z.string().trim().min(1).max(40),
  route: z.object({ channel_id: z.string().min(1).max(100), harness: z.string().min(1).max(20) }).optional(),
  distinct_reason: z.string().trim().min(1).max(500).optional(),
  check_token: z.string().max(200).optional(),
  request_attachment_ids: requestIds.optional(),
  input_mode: z.literal("decision").optional(),
});

/** A secret-entry card (v0.56): no options, no quality lint, and never a secret value (an unknown key such as "secret" is refused). Flat for the connector, nested `source` for BellTeam. */
export const secretCreateSchema = z.object({
  input_mode: z.literal("secret"),
  title: z.string().trim().min(1).max(120),
  context: z.string().trim().max(20000).default(""),
  options: z.array(z.never()).max(0).default([]),
  urgency: z.enum(URGENCIES).default("normal"),
  deadline: z.iso.datetime({ offset: true }).optional(),
  session_label: z.string().trim().min(1).max(200).optional(),
  requester: z.string().trim().min(1).max(60).optional(),
  requester_bot_id: z.string().regex(/^bot-[a-z0-9]+$/).max(64).optional(),
  client: z.string().trim().min(1).max(40).optional(),
  route: z.object({ channel_id: z.string().min(1).max(100), harness: z.string().min(1).max(20) }).optional(),
  source: z.object({
    requester: z.string().trim().min(1).max(60).optional(),
    requester_bot_id: z.string().regex(/^bot-[a-z0-9]+$/).max(64).optional(),
    session_label: z.string().trim().min(1).max(200).optional(),
  }).optional(),
  check_token: z.string().max(200).optional(),
  distinct_reason: z.string().max(500).optional(),
  request_attachment_ids: z.array(z.string()).max(0).optional(),
}).catchall(z.never());

function secretCreateInput(input: z.infer<typeof secretCreateSchema>, client: string): z.infer<typeof createSchema> {
  const requester = input.requester ?? input.source?.requester;
  const botId = input.requester_bot_id ?? input.source?.requester_bot_id;
  return {
    title: input.title, context: input.context, options: [], urgency: input.urgency, ...(input.deadline ? { deadline: input.deadline } : {}),
    session_label: input.session_label ?? input.source?.session_label ?? requester ?? client, ...(requester ? { requester } : {}), ...(botId ? { requester_bot_id: botId } : {}),
    client: input.client ?? client, ...(input.route ? { route: input.route } : {}),
  };
}

export const routeSchema = z.object({ channel_id: z.string().min(1).max(100), harness: z.string().min(1).max(20) });

export const amendSchema = z.object({
  route: routeSchema.optional(),
  version: z.number().int().positive(),
  note: z.string().trim().min(1).max(500),
  changes: z.object({
    request_attachment_ids: requestIds.optional(),
    title: z.string().trim().min(1).max(120).optional(),
    context: z.string().trim().min(1, "背景（context）が空です。先頭1〜2文で『何を決めたいか・結論と影響』を平易な言葉で書いてください。").max(20000).optional(),
    options: optionsSchema.optional(),
    recommendation: z.string().nullable().optional(),
    urgency: z.enum(URGENCIES).optional(),
    deadline: z.iso.datetime({ offset: true }).nullable().optional(),
  }).refine((changes) => Object.keys(changes).length > 0, "直す項目がありません"),
});

export const answerSchema = z.object({
  option_id: z.string().optional(),
  text: z.string().trim().max(5000).optional(),
  attachment_ids: z.array(z.string().min(1).max(100)).max(MAX_PER_ANSWER, `添付は${MAX_PER_ANSWER}ファイルまでです`).optional(),
  /** input_mode "secret" only: sent as is (never trimmed), sealed into secret_handoffs and kept nowhere else. */
  secret: z.string().min(1).max(10_000).optional(),
  secret_cancelled: z.literal(true).optional(),
  version: z.number().int().positive(),
}).refine((body) => body.option_id || body.text || body.attachment_ids?.length || body.secret || body.secret_cancelled, "選択肢・文・添付のどれかが必要です");

const CHECK_TTL_MS = 30 * 60_000;

/** AIが利用者へ申請の話をする時の伝え方。アプリは申請のIDを出さないので、IDで言われても利用者はどの申請か分からない（クオの指摘 2026-10-14）。 */
export const SPEAK_BY_TITLE = "利用者へこの申請の話をする時は、件名で伝えてください。アプリには件名・申請者・作業名が出て、申請のIDは出ません。IDは道具を呼ぶ時に使います。";

const urgencyRank: Record<string, number> = { high: 0, normal: 1, low: 2 };

function compareDeadlines(a: string | null, b: string | null) {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const milliseconds = Date.parse(a) - Date.parse(b);
  if (milliseconds) return milliseconds;
  // Date.parse truncates sub-millisecond digits that the input schema accepts.
  const fractionA = (a.match(/\.(\d+)/)?.[1] ?? "").replace(/0+$/, "");
  const fractionB = (b.match(/\.(\d+)/)?.[1] ?? "").replace(/0+$/, "");
  return fractionA < fractionB ? -1 : fractionA > fractionB ? 1 : 0;
}

const localized = (message: string, locale: Locale) => fixedErrorTranslation(message, locale) ?? message;

export class Decisions {
  private readonly db: Db;
  private readonly events: EventHub;

  constructor(db: Db, events: EventHub) {
    this.db = db;
    this.events = events;
  }

  private get vault() { return vaultOf(this.db); }

  // ---- 封をした中身（seal.ts）----

  /** Opens a stored row for one response (in memory only). A purged row (tombstone) has no content or metadata to open. */
  async open(row: Stored): Promise<Plain> {
    const purged = row.content_state === "purged";
    const set = row.sealed_set ?? row.user_id;
    const vault = this.vault;
    if (purged) {
      return {
        ...row, title: "", context: "", options: "[]", recommendation: null, answer: null, delivery_text: null, cancel_reason: null, distinct_reason: null,
        session_label: "", requester: null, requester_bot_id: null, client: "", route: null, delivery_detail: null,
        purged, historyRows: [], requestAttachmentList: [],
      };
    }
    const [values, metaValues, historyRows, requestAttachmentList, connectionLabel] = await Promise.all([
      Promise.all(CONTENT.map((c) => vault.open(set, `${row.id}|${c}`, row[c]))),
      Promise.all(META_SEALED.map((c) => vault.open(set, `${row.id}|${c}`, row[c]))),
      Promise.all(all<Omit<HistoryRow, "note"> & { note: string | Uint8Array | null }>(this.db, "select * from history where decision_id = ? order by id", row.id)
        .map(async (h) => ({ ...h, note: await vault.open(set, `${row.id}|note`, h.note) }))),
      Promise.all(all<Parameters<typeof attachmentMeta>[1]>(this.db,
        "select id,name,content_type,kind,size,sha256,created_at,sealed_set,user_id from attachments where decision_id=? and purpose='request' order by position", row.id)
        .map((a) => attachmentMeta(this.db, a))),
      this.openConnectionLabel(row),
    ]);
    const content = Object.fromEntries(CONTENT.map((c, i) => [c, values[i]])) as Content;
    const meta = Object.fromEntries(META_SEALED.map((c, i) => [c, metaValues[i]])) as Record<(typeof META_SEALED)[number], string | null>;
    return {
      ...row, ...content, ...meta,
      title: content.title ?? "", context: content.context ?? "", options: content.options ?? "[]",
      session_label: meta.session_label ?? "", client: meta.client ?? "",
      purged, historyRows, requestAttachmentList, ...(connectionLabel ? { connectionLabel } : {}),
    };
  }

  /** The app's form of a stored row. */
  async view(row: Stored) { return this.toApi(await this.open(row)); }

  private content(row: Plain): Content {
    return Object.fromEntries(CONTENT.map((c) => [c, row[c]])) as Content;
  }

  /** Seals every content column. Each write reseals the whole row, so it moves to the set's current data key on the way. */
  private async sealContent(set: string, id: string, content: Content): Promise<Sealed> {
    const vault = this.vault;
    const sealed = await Promise.all(CONTENT.map((c) => vault.seal(set, `${id}|${c}`, content[c])));
    return Object.fromEntries(CONTENT.map((c, i) => [c, sealed[i]])) as Sealed;
  }

  private sealNote(set: string, id: string, note: string) { return this.vault.seal(set, `${id}|note`, note); }

  /** Inside the write's transaction. */
  private writeContent(id: string, set: string, s: Sealed) {
    run(this.db, `update decisions set title = ?, norm_title = '', context = ?, options = ?, recommendation = ?, answer = ?, delivery_text = ?, cancel_reason = ?,
        distinct_reason = ?, content_state = 'sealed', sealed_set = ? where id = ?`,
      s.title, s.context, s.options, s.recommendation, s.answer, s.delivery_text, s.cancel_reason, s.distinct_reason, set, id);
  }

  /**
   * One write on a row: open it and prepare (checks and seals, async), then commit in one transaction only if the row is still the version
   * that was opened; otherwise start again on the new state. Checks that need the content run in prepare on the opened row.
   */
  private async change<P>(load: () => Stored, prepare: (row: Plain) => Promise<P>, commit: (row: Stored, prepared: P) => void): Promise<Plain> {
    for (let attempt = 0; ; attempt++) {
      const before = load();
      const prepared = await prepare(await this.open(before));
      const done = tx(this.db, () => {
        const row = load();
        if (row.version !== before.version) return false;
        commit(row, prepared);
        return true;
      });
      if (done) return this.open(load());
      if (attempt >= 4) throw new ApiError("conflict", "申請の内容が変わっています。最新の内容を確かめてください。");
    }
  }

  /** The AI has the decided state (its result was delivered or fetched, it read the decided request, or it cancelled it). */
  private seenByAi(id: string) {
    run(this.db, "update decisions set ai_seen_at = coalesce(ai_seen_at, ?) where id = ? and status in ('answered','cancelled')", now(), id);
  }

  // ---- 表示 ----

  toApi(row: Plain) {
    const source = {
      client: row.client, session_label: displayLabel(row), work_label: row.session_label,
      ...(row.requester ? { requester: row.requester } : {}),
      ...(row.requester_bot_id ? { requester_bot_id: row.requester_bot_id } : {}),
      ...(row.connectionLabel ? { connection_label: row.connectionLabel } : {}),
      via: row.via, ...(row.test ? { test: true } : {}),
    };
    if (row.purged) {
      // Tombstone: id, state and timestamps; the content went after the devices stored it (or after 7 days).
      return {
        id: row.id, title: "", context: "", request_attachments: [], options: [], ...(row.input_mode === "secret" ? { input_mode: "secret" } : {}), urgency: row.urgency, source, status: row.status,
        ...(row.delivery ? { delivery: row.delivery } : {}), resume_phrase: row.resume_phrase, content_removed: true, history: [],
        created_at: row.created_at, updated_at: row.updated_at, version: row.version,
      };
    }
    const history = row.historyRows.map((h) => ({
      at: h.at, kind: h.kind, by: h.by,
      ...(h.note ? { note: h.note } : {}),
      ...(h.fields ? { fields: JSON.parse(h.fields) as string[] } : {}),
    }));
    return {
      id: row.id,
      title: row.title,
      context: row.context,
      request_attachments: row.requestAttachmentList,
      options: JSON.parse(row.options) as Option[],
      ...(row.input_mode === "secret" ? { input_mode: "secret" } : {}),
      ...(row.recommendation ? { recommendation: row.recommendation } : {}),
      urgency: row.urgency,
      ...(row.deadline ? { deadline: row.deadline } : {}),
      source,
      status: row.status,
      ...(row.answer ? { answer: JSON.parse(row.answer) as Answer } : {}),
      ...(row.delivery ? { delivery: row.delivery } : {}),
      resume_phrase: row.resume_phrase,
      ...(row.cancel_reason ? { cancel_reason: row.cancel_reason } : {}),
      ...(row.distinct_reason ? { distinct_reason: row.distinct_reason } : {}),
      history,
      created_at: row.created_at,
      updated_at: row.updated_at,
      version: row.version,
    };
  }

  /** コネクタ（AI側）へ返す形。答えがあれば、AIへ渡す文も付ける。中身を消した申請は状態だけ（content_removed）。 */
  toAi(row: Plain, routeChannel?: string) {
    const route = row.route ? (JSON.parse(row.route) as Route) : null;
    return {
      decision_id: row.id,
      title: row.title,
      status: row.status,
      version: row.version,
      urgency: row.urgency,
      options: JSON.parse(row.options) as Option[],
      ...(row.input_mode === "secret" ? { input_mode: "secret" } : {}),
      ...(row.recommendation ? { recommendation: row.recommendation } : {}),
      ...(row.deadline ? { deadline: row.deadline } : {}),
      context: row.context,
      request_attachments: row.requestAttachmentList,
      session_label: row.session_label,
      ...(row.requester ? { requester: row.requester } : {}),
      this_session: !!routeChannel && route?.channel_id === routeChannel,
      ...(row.answer ? { answer: JSON.parse(row.answer) as Answer, answer_text: row.delivery_text } : {}),
      ...(row.delivery ? { delivery: row.delivery } : {}),
      ...(row.cancel_reason ? { cancel_reason: row.cancel_reason } : {}),
      ...(row.purged ? { content_removed: true, message: REMOVED_FOR_AI } : {}),
      ...(row.test ? { test: true } : {}),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** どの端末（接続）から出た申請か。接続が消えていれば付けない。 */
  private async openConnectionLabel(row: Pick<Stored, "connection_id" | "user_id">): Promise<string | undefined> {
    if (!row.connection_id) return undefined;
    const conn = get<{ label: string | Uint8Array; sealed_set: string | null; user_id: string }>(this.db, "select label, sealed_set, user_id from connections where id = ?", row.connection_id);
    if (!conn) return undefined;
    return (await this.vault.open(conn.sealed_set ?? conn.user_id, `conn|${row.connection_id}|label`, conn.label)) ?? undefined;
  }

  /** create/amend内で結ぶ。置換は全件検証してから、同じ取引で行う。名前は封をしたまま（sealed_set ごと）写す。 */
  private bindRequest(conn: Connection, id: string, ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new ApiError("validation_failed", "同じ申請画像が2回並んでいます。");
    type Item = Omit<Attachment, "name"> & { name: string | Uint8Array; sealed_set: string | null };
    const list = ids.map(aid => {
      const staged = get<Item>(this.db, "select * from request_uploads where id=? and connection_id=? and user_id=?", aid, conn.id, conn.user_id);
      const prior = get<Item>(this.db, "select * from attachments where id=? and decision_id=? and user_id=? and purpose='request'", aid,id,conn.user_id);
      if (!staged && !prior) throw new ApiError("validation_failed", "使えない申請画像があります。もう一度付け直してください。");
      return { item: (staged ?? prior)!, staged: !!staged };
    });
    if (list.reduce((n,a) => n+a.item.size,0) > MAX_ANSWER_BYTES) throw new ApiError("too_large", "申請画像は合計50MBまでです。");
    run(this.db, "delete from attachments where decision_id=? and purpose='request'", id);
    list.forEach(({item:a,staged},position) => {
      run(this.db, "insert into attachments (id,user_id,decision_id,name,content_type,kind,size,sha256,position,created_at,purpose,sealed_set) values (?,?,?,?,?,?,?,?,?,?,'request',?)", a.id,conn.user_id,id,a.name,a.content_type,a.kind,a.size,a.sha256,position,a.created_at,a.sealed_set);
      if (staged) run(this.db, "delete from request_uploads where id=?", a.id);
    });
  }

  private row(id: string): Stored | undefined {
    return get<Stored>(this.db, "select * from decisions where id = ?", id);
  }

  private history(id: string, kind: string, by: "ai" | "user", note?: Uint8Array | null, fields?: string[]) {
    run(this.db, "insert into history (decision_id, at, kind, by, note, fields) values (?, ?, ?, ?, ?, ?)",
      id, now(), kind, by, note ?? null, fields ? JSON.stringify(fields) : null);
  }

  private changed(row: Pick<Stored, "id" | "user_id" | "version">, change?: string, extra: Record<string, string> = {}) {
    this.events.publish(row.user_id, "decision.updated", { decision_id: row.id, version: row.version, ...(change ? { change } : {}), ...extra });
  }

  // ---- 利用者（アプリ・Web版）----

  forUser(userId: string, id: string): Stored {
    const row = this.row(id);
    if (!row || row.user_id !== userId) throw new ApiError("not_found", "その申請は見つかりません。");
    return row;
  }

  /** Tombstones are not listed: their content is in the devices' history now. */
  async list(userId: string, statuses: string[], limit: number, cursor: number) {
    const marks = statuses.map(() => "?").join(",");
    const rows = all<Stored>(this.db, `select * from decisions where user_id = ? and status in (${marks}) and content_state <> 'purged'`, userId, ...statuses);
    const openOnly = statuses.every((s) => OPEN.includes(s));
    rows.sort(openOnly
      ? (a, b) => (urgencyRank[a.urgency]! - urgencyRank[b.urgency]!)
        || compareDeadlines(a.deadline, b.deadline)
        || (a.created_at < b.created_at ? -1 : 1)
      : (a, b) => (a.updated_at < b.updated_at ? 1 : -1));
    const page = rows.slice(cursor, cursor + limit);
    const next = cursor + limit < rows.length ? String(cursor + limit) : undefined;
    return { items: await Promise.all(page.map((row) => this.view(row))), ...(next ? { next_cursor: next } : {}) };
  }

  async answer(userId: string, id: string, body: z.infer<typeof answerSchema>, locale: Locale = "ja") {
    this.vault.assertReady();
    if (body.secret !== undefined || body.secret_cancelled || this.forUser(userId, id).input_mode === "secret") return this.answerSecret(userId, id, body, locale);
    const answered = await this.change(() => this.forUser(userId, id), async (row) => {
      this.assertOpen(row, "user");
      if (row.version !== body.version) throw new ApiError("conflict", "AIが内容を直したか、別の画面で答えが出ています。最新の内容を確かめてください。", { decision: this.toApi(row) });
      const options = JSON.parse(row.options) as Option[];
      const option = body.option_id ? options.find((o) => o.id === body.option_id) : undefined;
      if (body.option_id && !option) throw new ApiError("validation_failed", "その選択肢はありません。");
      const ids = body.attachment_ids ?? [];
      const attachments = await Promise.all(this.stagedFor(row, ids).map((a) => attachmentMeta(this.db, a)));
      const answer: Answer = { ...(option ? { option_id: option.id } : {}), ...(body.text ? { text: body.text } : {}), ...(attachments.length ? { attachments } : {}), answered_at: now() };
      const check = row.test ? get<{ code: string }>(this.db, "select code from setup_checks where decision_id = ?", row.id) : undefined;
      const text = deliveryText(row, answer, option, check?.code);
      const set = row.sealed_set ?? row.user_id;
      return { ids, set, sealed: await this.sealContent(set, row.id, { ...this.content(row), answer: JSON.stringify(answer), delivery_text: text }) };
    }, (row, p) => {
      this.bindAttachments(row, p.ids);
      const at = now();
      run(this.db, "update decisions set status = 'answered', delivery = 'waiting', delivery_id = ?, delivery_detail = null, decided_at = ?, purge_by = ?, updated_at = ?, version = version + 1 where id = ?",
        uuid(), at, capFrom(at), at, row.id);
      this.writeContent(row.id, p.set, p.sealed);
      this.history(row.id, "answered", "user");
      if (row.test) run(this.db, "update setup_checks set status = 'waiting_ai' where decision_id = ?", row.id);
      const updated = this.row(row.id)!;
      this.changed(updated, "answered");
      if (row.test) this.events.publish(userId, "setup.updated", {});
      if (updated.connection_id) this.events.notifyConnection(updated.connection_id);
    });
    return this.toApi(answered);
  }

  /** 答えに結べる下書きの添付（この申請の、まだ結ばれていない下書きだけ）。全部を確かめてから返す。 */
  private stagedFor(row: Pick<Stored, "id" | "user_id">, ids: string[]) {
    if (new Set(ids).size !== ids.length) throw new ApiError("validation_failed", "同じ添付が2回並んでいます。");
    const found = ids.map((aid) => get<Parameters<typeof attachmentMeta>[1] & { position: number | null }>(this.db,
      "select id, name, content_type, kind, size, sha256, created_at, position, sealed_set, user_id from attachments where id = ? and decision_id = ? and user_id = ? and purpose = 'answer'", aid, row.id, row.user_id));
    if (found.some((a) => !a || a.position !== null)) throw new ApiError("validation_failed", "使えない添付があります。もう一度付け直してください。");
    const list = found.map((a) => a!);
    if (list.reduce((n, a) => n + a.size, 0) > MAX_ANSWER_BYTES) throw new ApiError("too_large", `1つの答えの添付は合計${formatBytes(MAX_ANSWER_BYTES)}までです。`);
    return list;
  }

  /**
   * 下書きの添付を答えに結ぶ（answer と同じ取引の中で呼ぶ）。全部がこの申請の、まだ結ばれていない下書きの時だけ結ぶ。
   * 結ばなかった下書きは消す（ファイルは Attachments.gc が消す）。
   */
  private bindAttachments(row: Pick<Stored, "id" | "user_id">, ids: string[]) {
    this.stagedFor(row, ids).forEach((a, i) => run(this.db, "update attachments set position = ? where id = ?", i, a.id));
    run(this.db, "delete from attachments where decision_id = ? and position is null", row.id);
  }

  // ---- 秘密入力（input_mode "secret"、api.md v0.56）----

  /** Creates a secret-entry card for a registered client or the connector. The card never carries a secret value. */
  async createSecret(conn: Connection, input: z.infer<typeof secretCreateSchema>, client: string, via: "connector" | "remote") {
    return this.create(conn, secretCreateInput(input, client), { via, secret: true });
  }

  /** The user submits (sealed into secret_handoffs only) or cancels a secret card. The decision, history, events and the idempotent reply never hold the value. */
  private async answerSecret(userId: string, id: string, body: z.infer<typeof answerSchema>, locale: Locale) {
    const cancelled = body.secret_cancelled === true;
    const updated = await this.change(() => this.forUser(userId, id), async (row) => {
      if (row.input_mode !== "secret") throw new ApiError("validation_failed", "この申請は秘密入力ではありません。");
      if (cancelled === (body.secret !== undefined)) throw new ApiError("validation_failed", "秘密情報の送信か、キャンセルのどちらか一方だけを指定してください。");
      this.assertOpen(row, "user");
      if (row.version !== body.version) throw new ApiError("conflict", "AIが内容を直したか、別の画面で答えが出ています。最新の内容を確かめてください。", { decision: this.toApi(row) });
      const set = row.sealed_set ?? row.user_id;
      if (cancelled) {
        const reason = localized("利用者が秘密情報の入力をキャンセルしました。", locale);
        return { set, cipher: null, note: await this.sealNote(set, row.id, reason), sealed: await this.sealContent(set, row.id, { ...this.content(row), cancel_reason: reason }) };
      }
      const answer: Answer = { secret_submitted: true, answered_at: now() };
      const text = `[Approval Box] あなたが出した秘密入力の申請 ${row.id}「${row.title}」に、利用者が秘密情報を送信しました。内容は申請に保存していません。作成元だけが secret/take で1回だけ受け取れます。`;
      return {
        set, note: null, cipher: await this.vault.seal(set, `secret|${row.id}`, body.secret!),
        sealed: await this.sealContent(set, row.id, { ...this.content(row), answer: JSON.stringify(answer), delivery_text: text }),
      };
    }, (row, p) => {
      const at = now();
      if (p.cipher) {
        run(this.db, "update decisions set status = 'answered', delivery = 'waiting', delivery_id = ?, delivery_detail = null, decided_at = ?, purge_by = ?, updated_at = ?, version = version + 1 where id = ?",
          uuid(), at, capFrom(at), at, row.id);
        run(this.db, "insert or replace into secret_handoffs (decision_id, ciphertext, expires_at) values (?, ?, ?)", row.id, p.cipher, new Date(Date.now() + SECRET_TTL_MS).toISOString());
        this.history(row.id, "answered", "user");
      } else {
        run(this.db, "update decisions set status = 'cancelled', decided_at = ?, purge_by = ?, updated_at = ?, version = version + 1 where id = ?", at, capFrom(at), at, row.id);
        this.history(row.id, "cancelled", "user", p.note);
      }
      this.writeContent(row.id, p.set, p.sealed);
      const next = this.row(row.id)!;
      this.changed(next, p.cipher ? "answered" : "cancelled");
      if (next.connection_id) this.events.notifyConnection(next.connection_id);
    });
    return this.toApi(updated);
  }

  /** The creator reads the submitted secret once: one transaction reads and deletes it. A repeat, an expired or a missing one is 410 gone. */
  async takeSecret(conn: Connection, id: string): Promise<string> {
    const row = this.forConnection(conn, id);
    const gone = () => new ApiError("gone", "この秘密情報はもう取り出せません（取り出し済みか、5分の期限切れです）。利用者にもう一度送ってもらってください。");
    const cipher = tx(this.db, () => {
      const h = get<{ ciphertext: Uint8Array; expires_at: string }>(this.db, "select ciphertext, expires_at from secret_handoffs where decision_id = ?", id);
      if (!h) return null;
      run(this.db, "delete from secret_handoffs where decision_id = ?", id);
      return h.expires_at > now() ? h.ciphertext : null;
    });
    if (!cipher) throw gone();
    const plain = await this.vault.open(row.sealed_set ?? row.user_id, `secret|${id}`, cipher);
    if (plain === null) throw gone();
    const taken = this.row(id);
    if (taken) this.markFetched(taken);
    return plain;
  }

  /** The creator withdraws its secret card because the user answered or cancelled elsewhere (BellTeam chat). A card that is already closed stays as it is. */
  async cancelSecretByCreator(conn: Connection, id: string, reason?: "submitted_externally" | "cancelled_externally") {
    const row = this.forConnection(conn, id);
    if (row.input_mode !== "secret") throw new ApiError("forbidden", "この操作は秘密入力の申請だけに使えます。");
    run(this.db, "delete from secret_handoffs where decision_id = ?", id);
    if (OPEN.includes(row.status)) {
      // The user reads this reason; the request comes from BellTeam, so their device's language decides.
      const locale = get<{ locale: Locale }>(this.db, "select locale from devices where user_id = ? order by rowid desc limit 1", row.user_id)?.locale ?? "ja";
      await this.cancel(conn, id, localized(reason === "submitted_externally" ? "BellTeamのチャットで送信されました。" : "BellTeamのチャットで取り消されました。", locale));
    }
    return this.view(this.forConnection(conn, id));
  }

  /** Hourly: an unclaimed secret is gone after its 5 minutes (take also refuses an expired one on its own). */
  pruneSecrets() {
    run(this.db, "delete from secret_handoffs where expires_at <= ?", now());
  }

  async setHold(userId: string, id: string, hold: boolean) {
    const status = hold ? "held" : "pending";
    const row = await this.change(() => this.forUser(userId, id), async (row) => { this.assertOpen(row, "user"); }, (row) => {
      if (row.status === status) return;
      run(this.db, "update decisions set status = ?, updated_at = ?, version = version + 1 where id = ?", status, now(), row.id);
      this.history(row.id, hold ? "held" : "unheld", "user");
      this.changed(this.row(row.id)!);
    });
    return this.toApi(row);
  }

  deleteClosed(userId: string) {
    return tx(this.db, () => {
      const ids = all<{ id: string }>(this.db, "select id from decisions where user_id = ? and status in ('answered','cancelled')", userId).map((r) => r.id);
      run(this.db, "delete from decisions where user_id = ? and status in ('answered','cancelled')", userId);
      for (const id of ids) this.events.publish(userId, "decision.deleted", { decision_id: id });
      return { deleted: ids.length };
    });
  }

  purgeExpired() {
    const users = all<{ id: string; retention_days: number }>(this.db, "select id, retention_days from users");
    for (const user of users) {
      const before = new Date(Date.now() - user.retention_days * 86400_000).toISOString();
      const ids = all<{ id: string }>(this.db, "select id from decisions where user_id = ? and status in ('answered','cancelled') and updated_at < ?", user.id, before);
      for (const { id } of ids) {
        run(this.db, "delete from decisions where id = ?", id);
        this.events.publish(user.id, "decision.deleted", { decision_id: id });
      }
    }
  }

  /**
   * Every minute (storage-lifecycle.md "Sealed content"): decided content goes once the AI has the
   * result and every keyhole (device) of the account acked storing it, or at purge_by (7 days) regardless; tombstones go TOMBSTONE_MS after;
   * replayable idempotency answers go after a day. Returns how many were purged (their attachment files go with the next Attachments.gc).
   * A failure leaves the rest for the next minute.
   */
  async sweepContent(at = Date.now()) {
    const iso = (ms: number) => new Date(ms).toISOString();
    const due = all<{ id: string; user_id: string }>(this.db, `select id, user_id from decisions d where content_state <> 'purged' and status in ('answered','cancelled') and (
        purge_by <= ?
        or (ai_seen_at is not null and exists (select 1 from keyholes k where k.entry = d.user_id)
          and not exists (select 1 from keyholes k where k.entry = d.user_id
            and not exists (select 1 from decision_stored s where s.decision_id = d.id and s.device = k.key))))`, iso(at));
    let purged = 0;
    for (const { id, user_id } of due) {
      tx(this.db, () => {
        const done = run(this.db, `update decisions set title = '', norm_title = '', context = '', options = '[]', recommendation = null, answer = null, delivery_text = null,
            cancel_reason = null, distinct_reason = null, session_label = '', requester = null, requester_bot_id = null, client = '', route = null, delivery_detail = null,
            content_state = 'purged', purged_at = ?, version = version + 1 where id = ? and content_state <> 'purged'`, iso(at), id).changes;
        if (!done) return;
        run(this.db, "delete from history where decision_id = ?", id);
        run(this.db, "delete from bridge_deliveries where decision_id = ? and state <> 'pending'", id);
        run(this.db, "delete from attachments where decision_id = ?", id);
        run(this.db, "delete from decision_stored where decision_id = ?", id);
        // A saved answer of a write on this request replays its content: it goes too.
        run(this.db, "delete from idempotency where user_id = ? and instr(route, ?) > 0", user_id, `/decisions/${id}/`);
        // d01: the delivery state (metadata, no content) rides along, so a device that missed a delivery change does not keep showing "waiting".
        const tomb = this.row(id)!;
        this.changed(tomb, "content_removed", tomb.delivery ? { delivery: tomb.delivery } : {});
        purged++;
      });
    }
    // Silent: devices delete their saved history on decision.deleted, and theirs lives until retention_days.
    run(this.db, "delete from decisions where content_state = 'purged' and purged_at < ?", iso(at - TOMBSTONE_MS));
    run(this.db, "delete from idempotency where created_at < ?", iso(at - DAY_MS));
    pruneRevokedConnections(this.db);
    return purged;
  }

  /** A device stored the decided request in its own history (POST /v1/decisions/{id}/stored). Idempotent; device = its keyhole. */
  stored(userId: string, id: string, device: string) {
    const row = this.forUser(userId, id);
    if (OPEN.includes(row.status)) throw new ApiError("conflict", "まだ決まっていない申請です。決まってから保存を知らせてください。");
    const removed = row.content_state === "purged";
    if (!removed) run(this.db, "insert or ignore into decision_stored (decision_id, device, at) values (?, ?, ?)", id, device, now());
    return { decision_id: id, stored: true, ...(removed ? { content_removed: true } : {}) };
  }

  /** Checks run on the opened row. The AI is told the decided state with this refusal, which counts as the AI having it. */
  private assertOpen(row: Plain, by: "ai" | "user") {
    if (OPEN.includes(row.status)) return;
    const message = row.purged
      ? (by === "ai" ? REMOVED_FOR_AI : "この申請はすでに決まり、中身はサーバーから消えています。")
      : row.status === "answered"
        ? (by === "ai" ? "利用者がすでに答えています。answer_text の答えに従ってください。" : "この申請にはすでに答えが出ています。")
        : (by === "ai" ? "この申請はすでに取り下げられています。" : "この申請はAIが取り下げました。");
    if (by === "ai") this.seenByAi(row.id);
    throw new ApiError("conflict", message, { decision: by === "ai" ? this.toAi(row) : this.toApi(row) });
  }

  // ---- AI（コネクタ）----

  forConnection(conn: Connection, id: string): Stored {
    const row = this.row(id);
    // 他の接続が出した申請は、見ることも直すこともできない。登録クライアントの作成元IDは全アカウント共通なので、アカウントも確かめる。
    if (!row || row.user_id !== conn.user_id || row.connection_id !== conn.id) throw new ApiError("not_found", "その申請は見つかりません。この接続から出した申請だけを扱えます。");
    return row;
  }

  async listMine(conn: Connection, routeChannel?: string) {
    const since = new Date(Date.now() - 86400_000).toISOString();
    const rows = all<Stored>(this.db,
      "select * from decisions where connection_id = ? and (status in ('pending','held') or updated_at >= ?) order by created_at desc",
      conn.id, since);
    return Promise.all(rows.map((row) => this.summary(row, undefined, routeChannel)));
  }

  private async title(row: Stored) {
    return row.content_state === "purged" ? "" : (await this.vault.open(row.sealed_set ?? row.user_id, `${row.id}|title`, row.title)) ?? "";
  }

  /** 同じ接続を共有するAIの一覧に、本文や回答・添付を含めない。 */
  private async summary(row: Stored, knownTitle?: string, routeChannel?: string) {
    const removed = row.content_state === "purged";
    const set = row.sealed_set ?? row.user_id;
    const [title, sessionLabel, requester] = removed
      ? ["", "", null]
      : await Promise.all([
        knownTitle !== undefined ? Promise.resolve(knownTitle) : this.title(row),
        this.vault.open(set, `${row.id}|session_label`, row.session_label),
        this.vault.open(set, `${row.id}|requester`, row.requester),
      ]);
    const route = !removed && row.route ? (JSON.parse(row.route) as Route) : null;
    return {
      decision_id: row.id, title, status: row.status, version: row.version,
      session_label: sessionLabel ?? "", ...(requester ? { requester } : {}),
      this_session: !!routeChannel && route?.channel_id === routeChannel,
      has_answer: row.answer !== null,
      ...(row.delivery ? { delivery: row.delivery } : {}),
      ...(removed ? { content_removed: true } : {}),
      ...(row.test ? { test: true } : {}),
      created_at: row.created_at, updated_at: row.updated_at,
    };
  }

  /** Refuses (503) without a window: nothing is ever stored in plaintext. */
  async create(conn: Connection, input: z.infer<typeof createSchema>, options: { test?: boolean; via?: "connector" | "remote"; secret?: boolean } = {}) {
    this.vault.assertReady();
    if (!options.test && !options.secret) {
      const issues = checkDecisionQuality(input);
      if (issues.length) throw new ApiError("validation_failed", formatQualityRejection(issues), { issues });
      await this.requireCheck(conn, input);
    }
    const prepared = await this.prepareCreate(conn, input, options);
    const row = tx(this.db, () => {
      if (!options.test && !options.secret) this.useCheck(conn, input.check_token!);
      return this.insert(conn, input, options, prepared);
    });
    return this.open(row);
  }

  private rateLimit(conn: Connection) {
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const recent = get<{ n: number }>(this.db, "select count(*) n from decisions where user_id = ? and created_at >= ?", conn.user_id, hourAgo)!.n;
    if (recent >= CREATE_LIMIT_PER_HOUR) throw new ApiError("rate_limited", "1時間に出せる申請の数を超えました。少し待ってください。", {}, 600);
  }

  /** The checks before the insert and the seals. Titles are sealed, so the duplicate check compares them opened. */
  private async prepareCreate(conn: Connection, input: z.infer<typeof createSchema>, options: { test?: boolean; secret?: boolean }) {
    this.rateLimit(conn);
    if (input.recommendation && !input.options.some((o) => o.id === input.recommendation)) throw new ApiError("validation_failed", "recommendation が選択肢のidにありません。");
    if (!options.test && !options.secret && !input.distinct_reason) {
      const norm = normalizeTitle(input.title);
      const open = all<Stored>(this.db, "select * from decisions where connection_id = ? and status in ('pending','held')", conn.id);
      const titles = await Promise.all(open.map((row) => this.title(row)));
      const existing = open.filter((_, i) => normalizeTitle(titles[i]!) === norm);
      if (existing.length) {
        throw new ApiError("duplicate_suspected",
          "同じ件名の申請がまだ答えを待っています。新しく出さず、amend_decision で直すか、cancel_decision で取り下げてください。別件なら distinct_reason を付けて出し直せます。",
          { existing: await Promise.all(existing.map((row) => this.summary(row, titles[open.indexOf(row)]!, input.route?.channel_id))) });
      }
    }
    const id = uniqueId(this.db);
    const [sealed, sessionLabel, requester, requesterBotId, client] = await Promise.all([
      this.sealContent(conn.user_id, id, {
        title: input.title, context: input.context, options: JSON.stringify(input.options), recommendation: input.recommendation ?? null,
        answer: null, delivery_text: null, cancel_reason: null, distinct_reason: input.distinct_reason ?? null,
      }),
      this.vault.seal(conn.user_id, `${id}|session_label`, input.session_label),
      this.vault.seal(conn.user_id, `${id}|requester`, input.requester ?? null),
      this.vault.seal(conn.user_id, `${id}|requester_bot_id`, input.requester_bot_id ?? null),
      options.test ? Promise.resolve(input.client) : this.vault.seal(conn.user_id, `${id}|client`, input.client),
    ]);
    return { id, sealed, meta: { sessionLabel, requester, requesterBotId, client } };
  }

  /** Inside the create's transaction. */
  private insert(conn: Connection, input: z.infer<typeof createSchema>, options: { test?: boolean; via?: "connector" | "remote"; secret?: boolean }, prepared: { id: string; sealed: Sealed; meta: { sessionLabel: Uint8Array; requester: Uint8Array | null; requesterBotId: Uint8Array | null; client: string | Uint8Array } }) {
    this.rateLimit(conn);
    const { id, sealed: s, meta: m } = prepared;
    const at = now();
    run(this.db, `insert into decisions (id, user_id, connection_id, route, title, norm_title, context, options, recommendation, urgency, deadline,
        client, session_label, requester, requester_bot_id, via, test, status, resume_phrase, distinct_reason, created_at, updated_at, version, content_state, sealed_set, input_mode)
        values (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 1, 'sealed', ?, ?)`,
      id, conn.user_id, conn.id, input.route ? JSON.stringify(input.route) : null, s.title, s.context,
      s.options, s.recommendation, input.urgency, input.deadline ?? null,
      m.client, m.sessionLabel, m.requester, m.requesterBotId, options.via ?? "connector", options.test ? 1 : 0, `Approval Box ${id} の答えを確認して続けて`, s.distinct_reason, at, at, conn.user_id, options.secret ? "secret" : "decision");
    this.bindRequest(conn, id, input.request_attachment_ids ?? []);
    this.history(id, "created", "ai");
    this.events.publish(conn.user_id, "decision.created", { decision_id: id, version: 1 });
    return this.row(id)!;
  }

  /**
   * 申請の前の確かめ（クオの裁定 2026-10-01、F4 可読性ゲート 2026-12-07 追記）。
   * まず構造・可読性のハードブロック（空の context、内部ID・ファイルパス混入、コード/ログ丸投げ、曖昧な選択肢）を通したうえで、
   * 自分の申請の一覧と check_token を返し、直す・取り下げる申請が無いかをAIに確かめさせる。
   * 名詞句のみの件名はソフト警告を添えて check_token を発行する。
   */
  private async requireCheck(conn: Connection, input: z.infer<typeof createSchema>) {
    if (input.check_token && this.checkUsable(conn, input.check_token)) return;
    const token = this.issueCheckToken(conn);
    const head = input.check_token ? "確認の札が古いか、もう使われています。もう一度確かめてください。\n" : "";
    // 名前を入れずに出すと、利用者のカードに誰の申請か出ない（ヘンゼル 2026-11-21）。名前を持たないAIは空のまま出し直せる。
    const nameless = input.requester ? "" : "申請者の名前（requester_name）が空です。このままでは利用者に誰からの申請か分かりません。Botや担当としての名前を持つなら、requester_name に入れて出し直してください。\n";
    const titleWarn = titleClarityWarning(input.title);
    const decisions = await this.listMine(conn, input.route?.channel_id);
    // 0.1.6までのコネクタは message だけをAIに見せる。一覧と札も message に入れ、古いコネクタのAIも出し直せるようにする。
    const list = decisions.length
      ? decisions.map((d) => `- ${d.decision_id}「${d.content_removed ? "（中身は削除済み）" : d.title}」 status=${d.status} version=${d.version}${d.has_answer ? " 答えあり" : ""}`).join("\n")
      : "（この端末から出した申請はありません）";
    throw new ApiError("confirm_required",
      `${head}${nameless}${titleWarn}申請はまだ受け付けていません。下は同じ接続から出した申請の要約一覧です。直す申請があれば amend_decision、要らなくなった申請があれば cancel_decision を先に済ませてください。答えが出ている申請は get_decision で確認してください。問題が無ければ、同じ申請に check_token: "${token}" を付けて出し直してください。\n${list}`,
      { check_token: token, decisions });
  }

  /** 単回・接続限定・TTL付きの check_token を発行する。requireCheck と list_my_decisions が使う（B4、2026-12-17）。 */
  issueCheckToken(conn: Connection): string {
    const token = secret("chk");
    const at = new Date();
    run(this.db, "delete from request_checks where expires_at < ?", at.toISOString());
    run(this.db, "insert into request_checks (token_hash, connection_id, created_at, expires_at) values (?, ?, ?, ?)",
      hash(token), conn.id, at.toISOString(), new Date(at.getTime() + CHECK_TTL_MS).toISOString());
    return token;
  }

  private checkUsable(conn: Connection, token: string) {
    const row = get<{ connection_id: string; expires_at: string; used_at: string | null }>(this.db, "select connection_id, expires_at, used_at from request_checks where token_hash = ?", hash(token));
    return !!row && row.connection_id === conn.id && !row.used_at && row.expires_at > now();
  }

  private useCheck(conn: Connection, token: string) {
    if (!this.checkUsable(conn, token)) throw new ApiError("conflict", "確認の札がもう使われています。申請を出し直してください。");
    run(this.db, "update request_checks set used_at = ? where token_hash = ?", now(), hash(token));
  }

  async amend(conn: Connection, id: string, body: z.infer<typeof amendSchema>) {
    const issues = checkDecisionQuality(body.changes, { partial: true });
    if (issues.length) throw new ApiError("validation_failed", formatQualityRejection(issues), { issues });
    const amended = await this.change(() => this.forConnection(conn, id), async (row) => {
      this.assertOpen(row, "ai");
      if (row.version !== body.version) throw new ApiError("conflict", "申請の内容が変わっています。最新の version で直してください。", { decision: this.toAi(row) });
      if (row.amend_count >= AMEND_LIMIT) throw new ApiError("rate_limited", "この申請はもう直せません（20回まで）。取り下げて出し直してください。");
      const c = body.changes;
      const options = c.options ?? (JSON.parse(row.options) as Option[]);
      const recommendation = c.recommendation === undefined ? row.recommendation : c.recommendation;
      if (recommendation && !options.some((o) => o.id === recommendation)) throw new ApiError("validation_failed", "recommendation が選択肢のidにありません。");
      const set = row.sealed_set ?? row.user_id;
      const sealed = await this.sealContent(set, row.id, { ...this.content(row), title: c.title ?? row.title, context: c.context ?? row.context, options: JSON.stringify(options), recommendation: recommendation ?? null });
      return { set, sealed, note: await this.sealNote(set, row.id, body.note) };
    }, (row, p) => {
      const c = body.changes;
      if (c.request_attachment_ids !== undefined) this.bindRequest(conn, row.id, c.request_attachment_ids);
      const fields = AMEND_FIELDS.filter((f) => c[f] !== undefined);
      run(this.db, `update decisions set urgency = ?, deadline = ?, route = ?, amend_count = amend_count + 1, updated_at = ?, version = version + 1 where id = ?`,
        c.urgency ?? row.urgency, c.deadline === undefined ? row.deadline : c.deadline, body.route ? JSON.stringify(body.route) : row.route, now(), row.id);
      this.writeContent(row.id, p.set, p.sealed);
      this.history(row.id, "amended", "ai", p.note, [...fields, ...(body.route && JSON.stringify(body.route) !== row.route ? ["route"] : [])]);
      this.changed(this.row(row.id)!, "amended");
    });
    return this.toAi(amended);
  }

  async resume(conn: Connection, id: string, route: Route) {
    const resumed = await this.change(() => this.forConnection(conn, id), async (row) => {
      if (row.status !== "answered") this.assertOpen(row, "ai");
    }, (row) => {
      if (row.status === "answered") {
        this.markFetched(row);
        this.seenByAi(row.id);
        return;
      }
      // Only the internal route moves: the user sees no change, so no version, history or event.
      run(this.db, "update decisions set route = ? where id = ?", JSON.stringify(route), row.id);
    });
    return this.toAi(resumed, route.channel_id);
  }

  async cancel(conn: Connection, id: string, reason: string) {
    const cancelled = await this.change(() => this.forConnection(conn, id), async (row) => {
      this.assertOpen(row, "ai");
      const set = row.sealed_set ?? row.user_id;
      return { set, sealed: await this.sealContent(set, row.id, { ...this.content(row), cancel_reason: reason }), note: await this.sealNote(set, row.id, reason) };
    }, (row, p) => {
      const at = now();
      // The AI cancelled it itself: it has the decided state.
      run(this.db, "update decisions set status = 'cancelled', decided_at = ?, purge_by = ?, ai_seen_at = ?, updated_at = ?, version = version + 1 where id = ?", at, capFrom(at), at, at, row.id);
      run(this.db, "delete from secret_handoffs where decision_id = ?", row.id);
      this.writeContent(row.id, p.set, p.sealed);
      run(this.db, "delete from attachments where decision_id = ? and position is null", row.id);
      this.history(row.id, "cancelled", "ai", p.note);
      if (row.test) run(this.db, "update setup_checks set status = 'untested', decision_id = null where decision_id = ?", row.id);
      this.changed(this.row(row.id)!, "cancelled");
    });
    return this.toAi(cancelled);
  }

  async aiView(conn: Connection, id: string, routeChannel?: string) {
    return this.toAi(await this.open(this.forConnection(conn, id)), routeChannel);
  }

  /** The AI reads one request (GET, get_decision). Reading a decided request counts as the AI having the result. */
  async aiRead(conn: Connection, id: string, routeChannel?: string) {
    const row = this.forConnection(conn, id);
    if (!OPEN.includes(row.status)) this.seenByAi(row.id);
    return this.aiView(conn, id, routeChannel);
  }

  /** リモートMCPのAIが答えを取った。 */
  markFetched(row: Stored) {
    if (row.status !== "answered" || row.delivery === "fetched") return;
    run(this.db, "update decisions set delivery = 'fetched', ai_seen_at = coalesce(ai_seen_at, ?), updated_at = ?, version = version + 1 where id = ?", now(), now(), row.id);
    this.changed(this.row(row.id)!, "delivery");
  }

  // ---- 配送（コネクタのデーモン）----

  async pendingDeliveries(conn: Connection) {
    const rows = all<Stored>(this.db, "select * from decisions where connection_id = ? and status = 'answered' and delivery = 'waiting' and route is not null order by updated_at", conn.id)
      // サーバーが自分で届ける道（call-bridge）は、コネクタのデーモンへ渡さない。
      .filter((row) => (JSON.parse(row.route!) as Route).harness !== SERVER_HARNESS && !this.carryHeld(row));
    const opened = await Promise.all(rows.map((stored) => this.open(stored)));
    // Opening awaits, so a claim may have arrived: check again and record the hand-over in one transaction (answer-delivery-once.md).
    return tx(this.db, () => opened.flatMap((row) => {
      const current = this.row(row.id);
      if (!current || current.status !== "answered" || current.delivery !== "waiting" || this.carryHeld(current)) return [];
      if (!current.handed_at) run(this.db, "update decisions set handed_at = ? where id = ?", now(), row.id);
      // 0.1.9からのコネクタは、配送の前に添付を端末へ保存し、その場所を文に書き足す。
      const attachments = (JSON.parse(row.answer!) as Answer).attachments;
      return [{ decision_id: row.id, delivery_id: row.delivery_id!, route: JSON.parse(row.route!) as Route, text: row.delivery_text!, ...(attachments?.length ? { attachments } : {}) }];
    }));
  }

  // ---- BellTeam carries the answer (docs/architecture/answer-delivery-once.md) ----

  /** An answer BellTeam may carry at all: from a BellTeam member, not a setup test, secret or call-bridge, and BellTeam has not failed to send it. */
  private carryEligible(row: Stored) {
    return row.status === "answered" && !row.carry_failed
      && row.requester_bot_id !== null && !row.test && row.input_mode !== "secret"
      && !(row.route && (JSON.parse(row.route) as Route).harness === SERVER_HARNESS);
  }

  /** Nobody has it: waiting and not handed to the connector, or given up by the connector (unknown, not handed) with no AI read. */
  private carryOpen(row: Stored) {
    return this.carryEligible(row) && !row.handed_at && (row.delivery === "waiting" || (row.delivery === "unknown" && !row.ai_seen_at));
  }

  /** The connector stays silent: BellTeam is connected and less than CARRY_MS have passed since the answer or the claim. */
  private carryHeld(row: Stored) {
    return row.delivery === "waiting" && this.carryOpen(row) && Date.now() - Date.parse(row.carry_claimed_at ?? row.decided_at!) < CARRY_MS
      && !!get(this.db, "select 1 from sessions where user_id = ? and client = 'bellteam' and expires_at >= ?", row.user_id, now());
  }

  carry(userId: string, id: string, state: "claim" | "delivered" | "failed") {
    const refuse = (reason: "claimed" | "not_available") => new ApiError("conflict", "申請の内容が変わっています。最新の内容を確かめてください。", { reason });
    return tx(this.db, () => {
      const row = this.forUser(userId, id);
      if (state === "claim") {
        // The connector has it and has not said yet: ask again, it may give it back.
        if (this.carryEligible(row) && row.delivery === "waiting" && row.handed_at) throw refuse("claimed");
        if (!this.carryOpen(row)) throw refuse("not_available");
        if (row.carry_claimed_at && Date.now() - Date.parse(row.carry_claimed_at) < CARRY_MS) throw refuse("claimed");
        run(this.db, "update decisions set carry_claimed_at = ? where id = ?", now(), id);
        return { decision_id: id, delivery: row.delivery };
      }
      if (!row.carry_claimed_at) throw refuse("not_available");
      // A finished delivery takes no report, and a failure after the hand-over changes nothing.
      const returned = row.delivery === "unknown" && !row.handed_at && !row.carry_failed;
      if ((row.delivery !== "waiting" && !returned) || (state === "failed" && (row.handed_at || row.carry_failed))) return { decision_id: id, delivery: row.delivery };
      if (state === "failed") run(this.db, "update decisions set carry_failed = 1 where id = ?", id);
      // Without a route no connector takes it, so the app offers the resume text. ai_seen_at stays empty either way: BellTeam's report only proves its queue saved the message.
      if (state === "delivered" || (!row.route && !returned)) {
        run(this.db, "update decisions set delivery = ?, delivery_detail = null, updated_at = ?, version = version + 1 where id = ?", state === "delivered" ? "delivered" : "unknown", now(), id);
        this.changed(this.row(id)!, "delivery");
      }
      // Failed: the connector takes it at once. Delivered after the hand-over: the daemon withdraws a copy it has not emitted.
      if (row.connection_id && (state === "failed" ? !!row.route && !returned : !!row.handed_at)) this.events.notifyConnection(row.connection_id);
      return { decision_id: id, delivery: this.row(id)!.delivery };
    });
  }

  /** サーバーが自分で届ける配送待ち（route.harness = callbridge）。送り始めた印（sending）が付いたものは含めない。 */
  async serverDeliveries(connectionId: string) {
    const rows = all<Stored>(this.db, "select * from decisions where connection_id = ? and status = 'answered' and delivery = 'waiting' and route is not null and (delivery_detail is null or (delivery_detail like 'retry_at:%' and substr(delivery_detail, 10) <= ?)) order by updated_at", connectionId, now())
      .filter((row) => (JSON.parse(row.route!) as Route).harness === SERVER_HARNESS);
    return Promise.all(rows.map(async (row) => ({
      decision_id: row.id, route: JSON.parse(row.route!) as Route,
      text: (await this.vault.open(row.sealed_set ?? row.user_id, `${row.id}|delivery_text`, row.delivery_text)) ?? "",
    })));
  }

  /** 送り始めた印。送信の途中でサーバーが止まったら、届いたか分からないので送り直さない。 */
  markSending(id: string) {
    return run(this.db, "update decisions set delivery_detail = 'sending' where id = ? and delivery = 'waiting'", id).changes > 0;
  }

  /** 通話未開設が確定した一時失敗だけを永続待機へ戻す。取得済みの回答には触れない。期限は答えた時刻（decided_at）から。 */
  deferServerDelivery(id: string, seconds: 30) {
    const row = this.row(id);
    const retryAt = Date.now() + seconds * 1000;
    const answeredAt = row?.decided_at ?? row?.updated_at;
    if (!row?.answer || !answeredAt || retryAt > Date.parse(answeredAt) + 10 * 60_000) return false;
    const at = new Date(retryAt).toISOString();
    return run(this.db, "update decisions set delivery_detail = ? where id = ? and status = 'answered' and delivery = 'waiting' and delivery_detail = 'sending'", `retry_at:${at}`, id).changes > 0;
  }

  /** 前回の送信の途中で止まった配送。 */
  interruptedServerDeliveries(connectionId: string) {
    return all<{ id: string }>(this.db, "select id from decisions where connection_id = ? and status = 'answered' and delivery = 'waiting' and delivery_detail = 'sending'", connectionId).map((r) => r.id);
  }

  async reportDelivery(conn: Connection, id: string, state: "delivered" | "unknown" | "failed", detail?: string, record: () => void = () => {}, released = false) {
    const peek = this.forConnection(conn, id);
    if (peek.status !== "answered" || peek.delivery !== "waiting") { record(); return { decision_id: id, delivery: peek.delivery }; }
    const sealedDetail = detail === undefined || detail === null ? null
      : isOperationalDeliveryDetail(detail) ? detail
      : await this.vault.seal(peek.sealed_set ?? peek.user_id, `${peek.id}|delivery_detail`, detail);
    return tx(this.db, () => {
      record();
      const row = this.forConnection(conn, id);
      if (row.status !== "answered" || row.delivery !== "waiting") return { decision_id: id, delivery: row.delivery };
      // 届いたか確かめられない配送と、届けられなかった配送は、どちらも利用者には「届いたか不明」として見せる。
      const delivery = state === "delivered" ? "delivered" : "unknown";
      // Released: nobody received it and the connector will not wake anyone, so the hand-over ends and BellTeam may claim it.
      const release = state === "failed" && released && !row.carry_failed;
      run(this.db, "update decisions set delivery = ?, delivery_detail = ?, handed_at = iif(?, null, handed_at), updated_at = ?, version = version + 1 where id = ?", delivery, sealedDetail, release ? 1 : 0, now(), row.id);
      if (delivery === "delivered") this.seenByAi(row.id);
      if (row.test && delivery !== "delivered") {
        run(this.db, "update setup_checks set status = 'failed', failed_step = 'delivery', detail = ? where decision_id = ?", detail ?? state, row.id);
        this.events.publish(row.user_id, "setup.updated", {});
      }
      this.changed(this.row(row.id)!, "delivery");
      return { decision_id: id, delivery };
    });
  }

  // ---- セットアップ確認 ----

  async startSetupTest(conn: Connection, client: string, os: string | undefined, route: Route | undefined, sessionLabel: string) {
    this.vault.assertReady();
    const replaced = "新しいテストに置き換えた";
    const previous = get<{ decision_id: string | null }>(this.db, "select decision_id from setup_checks where connection_id = ? and client = ?", conn.id, client);
    const old = previous?.decision_id ? this.row(previous.decision_id) : undefined;
    // The test it replaces is cancelled in the same transaction; its content is resealed with the reason first.
    const ending = old && OPEN.includes(old.status) ? await (async () => {
      const row = await this.open(old);
      const set = old.sealed_set ?? old.user_id;
      return { id: old.id, version: old.version, set, sealed: await this.sealContent(set, old.id, { ...this.content(row), cancel_reason: replaced }), note: await this.sealNote(set, old.id, replaced) };
    })() : undefined;
    const input = {
      title: "Approval Boxの接続テスト",
      context: "Approval Boxのセットアップ確認です。どちらを選んでもかまいません。答えがAIまで届けば、このAIは確認済みになります。",
      options: [{ id: "ok", label: "届いた（テスト）" }, { id: "again", label: "もう一度（テスト）" }],
      urgency: "normal", session_label: sessionLabel, client, ...(route ? { route } : {}),
    } as z.infer<typeof createSchema>;
    const prepared = await this.prepareCreate(conn, input, { test: true });
    const row = tx(this.db, () => {
      const current = ending ? this.row(ending.id) : undefined;
      if (ending && current && current.version === ending.version) {
        const at = now();
        run(this.db, "update decisions set status = 'cancelled', decided_at = ?, purge_by = ?, updated_at = ?, version = version + 1 where id = ?", at, capFrom(at), at, ending.id);
        this.writeContent(ending.id, ending.set, ending.sealed);
        run(this.db, "delete from attachments where decision_id = ? and position is null", ending.id);
        this.history(ending.id, "cancelled", "ai", ending.note);
        this.changed(this.row(ending.id)!, "cancelled");
      }
      const row = this.insert(conn, input, { test: true }, prepared);
      const at = now();
      run(this.db, `insert into setup_checks (id, user_id, connection_id, client, os, status, decision_id, code, tested_at)
          values (?, ?, ?, ?, ?, 'waiting_answer', ?, ?, ?)
          on conflict (connection_id, client) do update set os = excluded.os, status = 'waiting_answer', decision_id = excluded.decision_id,
          code = excluded.code, tested_at = excluded.tested_at, failed_step = null, detail = null`,
        uuid(), conn.user_id, conn.id, client, os ?? null, row.id, testCode(), at);
      this.events.publish(conn.user_id, "setup.updated", {});
      return row;
    });
    return this.toAi(await this.open(row), route?.channel_id);
  }

  /**
   * peer-channel の道（c8c、契約 Q8）: 接続テストはAIの端末で答えと確認コードを確かめる。サーバーへ届くのは「このAIの確認が済んだ」の印だけで、
   * 申請・答え・コードは来ない。印は接続トークンの持ち主（コネクタ）の自己申告で、今の購入の前の確認（setup.verified）にだけ使う。
   */
  setupVerified(conn: Connection, client: string, os: string | undefined) {
    return tx(this.db, () => {
      const at = now();
      run(this.db, `insert into setup_checks (id, user_id, connection_id, client, os, status, decision_id, code, tested_at, passed_at)
          values (?, ?, ?, ?, ?, 'passed', null, null, ?, ?)
          on conflict (connection_id, client) do update set os = coalesce(excluded.os, os), status = 'passed', decision_id = null, code = null,
          tested_at = excluded.tested_at, passed_at = excluded.passed_at, failed_step = null, detail = null`,
        uuid(), conn.user_id, conn.id, client, os ?? null, at, at);
      run(this.db, "update users set setup_verified_at = coalesce(setup_verified_at, ?) where id = ?", at, conn.user_id);
      this.events.publish(conn.user_id, "setup.updated", {});
      return { status: "passed", client };
    });
  }

  confirmSetupTest(conn: Connection, id: string, code: string) {
    return tx(this.db, () => {
      const row = this.forConnection(conn, id);
      const check = get<{ id: string; code: string; status: string }>(this.db, "select id, code, status from setup_checks where decision_id = ?", row.id);
      if (!check) throw new ApiError("not_found", "この申請は接続テストではありません。");
      if (check.code !== code.trim()) throw new ApiError("validation_failed", "確認コードが違います。届いた答えに書かれたコードをそのまま渡してください。");
      const at = now();
      run(this.db, "update setup_checks set status = 'passed', passed_at = ?, failed_step = null, detail = null where id = ?", at, check.id);
      // 確認コードはAIへ配送した本文の中にしか無い。これが返ってきたなら、答えはAIまで届いている。
      if (row.delivery !== "delivered" && row.delivery !== "fetched") {
        run(this.db, "update decisions set delivery = 'delivered', updated_at = ?, version = version + 1 where id = ?", at, row.id);
        this.changed(this.row(row.id)!, "delivery");
      }
      this.seenByAi(row.id);
      run(this.db, "update users set setup_verified_at = coalesce(setup_verified_at, ?) where id = ?", at, conn.user_id);
      this.events.publish(conn.user_id, "setup.updated", {});
      return { status: "passed", client: get<{ client: string }>(this.db, "select client from setup_checks where id = ?", check.id)!.client };
    });
  }
}

/** The 7-day cap from the moment a request was decided. */
const capFrom = (at: string) => new Date(Date.parse(at) + PURGE_CAP_MS).toISOString();
type Sealed = Record<(typeof CONTENT)[number], Uint8Array | null>;

/** The title and labels a notification shows (push.ts), opened in memory; undefined for a tombstone or an unknown id. */
export async function headline(db: Db, id: string) {
  const row = get<Pick<Stored, "user_id" | "title" | "session_label" | "requester" | "via" | "route" | "content_state" | "sealed_set">>(db,
    "select user_id, title, session_label, requester, via, route, content_state, sealed_set from decisions where id = ?", id);
  if (!row || row.content_state === "purged") return undefined;
  const set = row.sealed_set ?? row.user_id;
  const vault = vaultOf(db);
  const [title, sessionLabel, requester] = await Promise.all([
    vault.open(set, `${id}|title`, row.title),
    vault.open(set, `${id}|session_label`, row.session_label),
    vault.open(set, `${id}|requester`, row.requester),
  ]);
  return { title: title ?? "", session_label: sessionLabel ?? "", requester, via: row.via, route: row.route };
}

/**
 * 一覧・通知に出す一行。「誰から / 何の仕事」。今のアプリは session_label だけを出すので、申請者をここへ入れて返す。
 * 作業名が申請者の名前で始まる時は足さない（AIが作業名へ自分で名前を書いた申請を、二重にしない）。
 * call-bridge の接続は、名前がAIの自己申告だと分かるように書く（マリアンの指摘。今までの形のまま）。
 */
export function displayLabel(row: Pick<Row, "session_label" | "requester" | "via" | "route">): string {
  const work = row.session_label;
  const who = row.requester;
  if (!who || work.startsWith(who)) return work;
  const route = row.route ? (JSON.parse(row.route) as Route) : null;
  const declared = row.via === "remote" && route?.harness === SERVER_HARNESS;
  return `${who}${declared ? "（申告）" : ""} / ${work}`;
}

function uniqueId(db: Db): string {
  for (;;) {
    const id = decisionId();
    if (!get(db, "select 1 from decisions where id = ?", id)) return id;
  }
}

function deliveryText(row: Row, answer: Answer, option: Option | undefined, code?: string): string {
  // AIが「外から差し込まれた指示」と疑わないよう、自分が出した申請への利用者の答えだと最初に書く。
  const lines = [`[Approval Box] あなたが request_decision で出した申請 ${row.id}「${row.title}」に、利用者が答えました。`];
  if (option) lines.push(`答え: ${option.label}（option_id=${option.id}）`);
  if (answer.text) lines.push(option ? `添え書き: ${answer.text}` : `答え（文）: ${answer.text}`);
  if (answer.attachments?.length) {
    lines.push(`添付 ${answer.attachments.length}件（Approval Boxの get_attachment に decision_id="${row.id}" と attachment_id を渡すと取れます）:`);
    answer.attachments.forEach((a, i) => lines.push(`${i + 1}. ${a.name}（${a.content_type}、${formatBytes(a.size)}） attachment_id=${a.id}`));
  }
  if (code) {
    lines.push("", `これはあなたが setup_test で始めた接続テストです。確認コード: ${code}`,
      `Approval Boxの confirm_setup_test を decision_id="${row.id}", code="${code}" で呼んでください。それでセットアップ確認が終わります。`);
  } else {
    const next = option ? "この答えに従って作業を続けてください。" : answer.text ? "この指示に従って作業を続けてください。" : "添付を確かめて作業を続けてください。";
    lines.push("", next, SPEAK_BY_TITLE);
  }
  return lines.join("\n");
}
