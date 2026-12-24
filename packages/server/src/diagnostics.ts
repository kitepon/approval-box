import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import { Hono } from "hono";
import { z } from "zod";
import { type Db, all, get, run, tx } from "./db.ts";
import { readLimited } from "./attachments.ts";
import { ApiError } from "./errors.ts";

export const OPERATIONS = ["decisions.list","decisions.detail","decisions.answer","decisions.hold","decisions.unhold","decisions.delete","attachments.list","attachments.upload","attachments.download","attachments.delete","auth.apple","auth.google","auth.logout","account.get","account.settings","account.delete","devices.register","devices.delete","connections.list","connections.delete","tokens.list","tokens.create","tokens.delete","onboarding","pairing.lookup","pairing.claim","pairing.reject","billing.verify","events","storekit.environment","storekit.purchase","storekit.restore","storekit.updates","session.read","session.save","session.clear","notifications.authorization","notifications.register","notifications.badge","attachments.preview","attachments.read","app.operation","app.crash","app.hang","app.answer","app.approveDevice","app.attachmentDrafts","app.claimPairing","app.confirmWrites","app.deleteAccount","app.deleteHistory","app.hold","app.issue","app.loadConnections","app.loadLinkedDevices","app.loadSettings","app.logout","app.lookupPairing","app.more","app.open","app.previewAttachment","app.refresh","app.registerDevice","app.rejectPairing","app.removeAttachment","app.removeConnection","app.revoke","app.saveRetention","app.signIn","app.startHandoffLogin","app.startLogin","app.stopAllOtherDevices","app.stopDevice","app.useDevelopmentSession","app.waitForHandoff","app.watchEventStream","app.startAddRequest","app.waitForAdd","app.answerAdd","peer.carry","peer.deviceCarry","peer.state","account.export","attachments.clear","app.takeReturn","app.sendSecret","app.startPeerOver","app.peerPassEnded","app.loadPeerDevices","app.removePeerKeys","app.approvePeer","history.keep","request_images.read","request_images.preview"] as const;
export const DECODING_KEYS = ["id","title","context","options","label","recommendation","urgency","deadline","source","client","sessionLabel","via","test","status","answer","optionId","text","answeredAt","attachments","delivery","resumePhrase","createdAt","updatedAt","version","history","at","kind","by","note","fields","cancelReason","distinctReason","items","nextCursor","os","clients","lastSeenAt","lastUsedAt","token","setupCommand","steps","copy","connectionId","decisionId","passedAt","testedAt","failedStep","detail","userId","plan","expiresAt","store","setup","verified","checks","login","retentionDays","session","user","deleted","pairingId","deviceName","contentType","size","sha256","error","code","message","other"] as const;
const integer = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const nonnegative = integer.min(0);
export const diagnosticSchema = z.strictObject({
  event_id: z.uuid(), occurred_at: z.iso.datetime({ offset: true }),
  code: z.enum(["api_failed","decoding_failed","processing_failed","crash","hang","cancelled"]),
  module: z.enum(["api","processing","metrickit"]),
  app_version: z.string().max(48).regex(/^\d+\.\d+\.\d+\(\d+\)$/),
  device_type: z.enum(["iPhone","iPad","Mac"]), os_version: z.string().max(32).regex(/^\d+\.\d+\.\d+$/),
  diagnostic_log: z.strictObject({
    trigger: z.enum(["initial_refresh","foreground_refresh","toolbar_refresh","pull_refresh","notification_refresh","login","answer","hold","load_more","events"]).optional(),
    operation: z.enum(OPERATIONS), http_method: z.enum(["GET","POST","PATCH","DELETE"]).optional(),
    request_key_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    http_status: integer.min(100).max(599).optional(), response_format: z.enum(["json","html","empty","other"]).optional(),
    error_domain: z.enum(["NSURLErrorDomain","NSCocoaErrorDomain","UNErrorDomain","com.apple.AuthenticationServices.AuthorizationError","DecodingError","HTTP","StoreKit","MetricKit","other"]).optional(),
    error_code: integer.optional(), client_code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(), decoding_kind: z.enum(["typeMismatch","valueNotFound","keyNotFound","dataCorrupted"]).optional(),
    decoding_path: z.array(z.union([z.enum(DECODING_KEYS),nonnegative])).max(32).optional(),
    handling: z.enum(["normal_cancel","reconnecting","retry_available","handling_failed","unassessed"]).optional(),
    impact_assessment: z.strictObject({severity: z.enum(["info","warn","high","fatal"]), summary: z.string().trim().min(1).max(1000), recovery: z.enum(["recovered","unrecovered","unknown"])}).optional(),
    user_visible: z.boolean(), cancellation: z.enum(["system","user","unexpected"]).optional(),
    signal: integer.optional(), exception_type: integer.optional(), exception_code: integer.optional(),
    hang_duration_ms: z.number().finite().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    stack_frames: z.array(z.strictObject({binary_uuid: z.uuid(),offset:nonnegative,sample_count:nonnegative.optional()})).max(32).optional(),
  }).refine(d => d.client_code === undefined || d.http_status === undefined, {message: "client_code is only for failures without an HTTP status", path: ["client_code"]}),
});
type Diagnostic = z.infer<typeof diagnosticSchema>;
export const investigationInputSchema = z.strictObject({
  summary: z.string().trim().min(1).max(4000),
  evidence: z.array(z.string().trim().min(1).max(1000)).max(20),
});
export type DiagnosticInvestigation = z.infer<typeof investigationInputSchema> & { updated_at: string };
type InvestigationRow = { summary: string; evidence: string; updated_at: string };
function investigationOf(row: InvestigationRow): DiagnosticInvestigation {
  return { summary: row.summary, evidence: JSON.parse(row.evidence) as string[], updated_at: row.updated_at };
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function diagnosticFingerprint(input: Diagnostic) {
  const d = input.diagnostic_log;
  return hash(canonical([input.code,input.module,input.device_type,d.operation,d.http_method ?? null,d.error_domain ?? null,d.error_code ?? null,d.http_status ?? null,d.response_format ?? null,d.decoding_kind ?? null,d.decoding_path?.map(k=>typeof k === "number" ? "[]" : k) ?? null,d.cancellation ?? null,d.user_visible,d.signal ?? null,d.exception_type ?? null,d.exception_code ?? null,d.stack_frames?.[0]?.binary_uuid.toLowerCase() ?? null,d.stack_frames?.[0]?.offset ?? null,...(d.client_code === undefined ? [] : [d.client_code])]));
}
function referenceOnly(input: Diagnostic) {
  const d = input.diagnostic_log, a = d.impact_assessment;
  if (!a || a.severity !== "info" || a.recovery !== "recovered") return false;
  if (d.handling === "normal_cancel") return input.code === "cancelled" && (d.cancellation === "user" || d.cancellation === "system");
  // 想定外の取消も、送信元が再試行・再接続での回復を観測していれば参考に留める（v0.28）。
  return (input.code === "api_failed" || input.code === "cancelled") && (d.handling === "reconnecting" || d.handling === "retry_available");
}
function assessmentNote(input: Diagnostic, at: string): DiagnosticInvestigation | undefined {
  const d = input.diagnostic_log, a = d.impact_assessment;
  if (!a) return undefined;
  return {summary: `送信元の影響評価（環境原因・アプリ欠陥の断定ではありません）: ${a.summary}`, evidence: [`handling=${d.handling ?? "unassessed"}; severity=${a.severity}; recovery=${a.recovery}; event_id=${input.event_id}`], updated_at: at};
}
const operationLabels: Record<Diagnostic["diagnostic_log"]["operation"], string> = {
  "decisions.list": "承認一覧取得", "decisions.detail": "承認詳細取得", "decisions.answer": "承認回答", "decisions.hold": "承認保留", "decisions.unhold": "保留解除", "decisions.delete": "承認削除",
  "attachments.list": "添付一覧取得", "attachments.upload": "添付送信", "attachments.download": "添付取得", "attachments.delete": "添付削除",
  "auth.apple": "Appleログイン", "auth.google": "Googleログイン", "auth.logout": "ログアウト", "account.get": "アカウント取得", "account.settings": "設定更新", "account.delete": "アカウント削除",
  "devices.register": "端末登録", "devices.delete": "端末登録解除", "connections.list": "接続一覧取得", "connections.delete": "接続削除", "tokens.list": "トークン一覧取得", "tokens.create": "トークン作成", "tokens.delete": "トークン削除",
  "onboarding": "初期設定", "pairing.lookup": "ペアリング照会", "pairing.claim": "ペアリング承認", "pairing.reject": "ペアリング拒否", "billing.verify": "購入検証", "events": "承認更新の監視",
  "storekit.environment": "購入環境取得", "storekit.purchase": "購入", "storekit.restore": "購入復元", "storekit.updates": "購入更新の監視", "session.read": "セッション読取り", "session.save": "セッション保存", "session.clear": "セッション消去",
  "notifications.authorization": "通知許可要求", "notifications.register": "通知登録", "notifications.badge": "通知バッジ更新", "attachments.preview": "添付表示", "attachments.read": "添付読取り", "app.operation": "アプリ処理", "app.crash": "アプリ異常終了", "app.hang": "アプリ応答監視",
  "app.answer": "アプリ: 回答", "app.approveDevice": "アプリ: 端末の承認", "app.attachmentDrafts": "アプリ: 添付の下書き", "app.claimPairing": "アプリ: 接続の承認", "app.confirmWrites": "アプリ: 書込みの確認", "app.deleteAccount": "アプリ: アカウント削除", "app.deleteHistory": "アプリ: 履歴削除", "app.hold": "アプリ: 保留", "app.issue": "アプリ: コードの発行", "app.loadConnections": "アプリ: 接続一覧の読込み", "app.loadLinkedDevices": "アプリ: 端末一覧の読込み", "app.loadSettings": "アプリ: 設定の読込み", "app.logout": "アプリ: ログアウト", "app.lookupPairing": "アプリ: 接続の照会", "app.more": "アプリ: 続きの読込み", "app.open": "アプリ: 開く", "app.previewAttachment": "アプリ: 添付の表示", "app.refresh": "アプリ: 更新", "app.registerDevice": "アプリ: 端末登録", "app.rejectPairing": "アプリ: 接続の拒否", "app.removeAttachment": "アプリ: 添付の削除", "app.removeConnection": "アプリ: 接続の削除", "app.revoke": "アプリ: 取消し", "app.saveRetention": "アプリ: 保存期間の保存", "app.signIn": "アプリ: サインイン", "app.startHandoffLogin": "アプリ: スマホの承認でログイン開始", "app.startLogin": "アプリ: ログイン開始", "app.stopAllOtherDevices": "アプリ: ほかの端末をすべて停止", "app.stopDevice": "アプリ: 端末の停止", "app.useDevelopmentSession": "アプリ: 開発用セッション", "app.waitForHandoff": "アプリ: スマホの承認待ち", "app.watchEventStream": "アプリ: 更新の監視", "app.startAddRequest": "アプリ: 端末の追加を待つ開始", "app.waitForAdd": "アプリ: 端末の追加の承認待ち", "app.answerAdd": "アプリ: 別の端末のQRに答える", "peer.carry": "新しい道: AI の接続の引き継ぎ", "peer.deviceCarry": "新しい道: 端末の追加", "peer.state": "新しい道: 端末の状態", "account.export": "アカウントの書き出し", "attachments.clear": "添付の片付け",
  "app.takeReturn": "アプリ: 戻り先の受取り", "app.sendSecret": "アプリ: 秘密の送信", "app.startPeerOver": "アプリ: 新しい道のやり直し", "app.peerPassEnded": "アプリ: 新しい道のログイン終了", "app.loadPeerDevices": "アプリ: 新しい道の端末一覧の読込み", "app.removePeerKeys": "アプリ: 端末の鍵の削除", "app.approvePeer": "アプリ: 新しい道の端末の承認",
  "history.keep": "履歴の保存", "request_images.read": "申請画像の読取り", "request_images.preview": "申請画像の表示",
};
/** 読取り用の説明だけを作る。欠測は補完せず、受付・保存・集約の判定に使わない。 */
function diagnosticReportSummary(input: Diagnostic): string {
  const d = input.diagnostic_log;
  const failure = {api_failed: "API処理失敗", decoding_failed: "デコード失敗", processing_failed: "処理失敗", crash: "クラッシュ", hang: "応答停止", cancelled: "取消"}[input.code];
  const details = [
    d.http_method,
    d.http_status === undefined ? undefined : `HTTP ${d.http_status}`,
    d.response_format === undefined ? undefined : `応答形式=${d.response_format}`,
    d.error_domain === undefined ? undefined : `domain=${d.error_domain}`,
    d.error_code === undefined ? undefined : `code=${d.error_code}`,
    d.client_code === undefined ? undefined : `client_code=${d.client_code}`,
    d.decoding_kind === undefined ? undefined : `decode=${d.decoding_kind}`,
    d.cancellation === undefined ? undefined : `取消種別=${d.cancellation}`,
    d.signal === undefined ? undefined : `signal=${d.signal}`,
    d.exception_type === undefined ? undefined : `exception_type=${d.exception_type}`,
    d.exception_code === undefined ? undefined : `exception_code=${d.exception_code}`,
    d.hang_duration_ms === undefined ? undefined : `停止時間=${d.hang_duration_ms}ms`,
  ].filter(v => v !== undefined).join("、");
  const handling = d.handling ?? "不明（未送信）";
  const recovery = d.impact_assessment?.recovery ?? "不明（未送信）";
  return `${operationLabels[d.operation]}（${d.operation}）: ${failure}（${details || "詳細不明"}）。対処=${handling}、回復=${recovery}、利用者への表示=${d.user_visible ? "あり" : "なし"}。${input.device_type} / ${input.app_version}`;
}
function severity(input: Diagnostic) {
  if (input.diagnostic_log.impact_assessment) return input.diagnostic_log.impact_assessment.severity;
  if (input.code === "crash") return "fatal";
  if (input.code === "cancelled") return input.diagnostic_log.user_visible || input.diagnostic_log.cancellation === "unexpected" ? "warn" : "info";
  return "high";
}
/** 診断は利用者IDを保存しない（クオの方針 2026-11-19）。受付はsession認証で、利用者ごとの上限だけをメモリで数える。 */
export class Diagnostics {
  readonly db: Db;
  // shortcut: per-user limit lives in process memory, so a restart resets it; move it to a shared store if the server runs as several processes.
  private perUser = { bucket: "", counts: new Map<string, number>() };
  constructor(db: Db) { this.db = db; }
  prune() {
    const cutoff = new Date(Date.now()-30*86400_000).toISOString();
    run(this.db,"delete from diagnostics where received_at < ?",cutoff);
    run(this.db,"delete from diagnostics where id not in (select id from diagnostics order by id desc limit 10000)");
    const aggregateCutoff = new Date(Date.now()-120*86400_000).toISOString();
    run(this.db,"delete from diagnostic_groups where last_seen < ?",aggregateCutoff);
    run(this.db,"delete from diagnostic_receipts where created_at < ?",aggregateCutoff);
    run(this.db,"delete from diagnostic_rate where bucket < ?", new Date(Date.now()-2*3600_000).toISOString().slice(0,13));
  }
  accept(userId: string, input: Diagnostic, key?: string) {
    if (key && key !== input.event_id) throw new ApiError("validation_failed","Idempotency-Key は event_id と同じ値にしてください。");
    if (Date.parse(input.occurred_at) > Date.now()+86400_000) throw new ApiError("validation_failed","occurred_at が未来すぎます。");
    const payload = canonical(input), digest = hash(payload);
    return tx(this.db,()=>{
      const prior = get<{payload_hash:string}>(this.db,"select payload_hash from diagnostic_receipts where event_id=?",input.event_id);
      if (prior) {
        if (prior.payload_hash !== digest) throw new ApiError("conflict","同じ event_id の内容が変わっています。");
        return {event_id:input.event_id,accepted:true,duplicate:true};
      }
      const at = new Date().toISOString(), bucket = at.slice(0,13);
      if (this.perUser.bucket !== bucket) this.perUser = { bucket, counts: new Map() };
      const mine = this.perUser.counts.get(userId) ?? 0;
      const global = get<{count:number}>(this.db,"select count from diagnostic_rate where bucket=? and scope='global'",bucket)?.count ?? 0;
      if (mine >= 60 || global >= 1000) throw new ApiError("rate_limited","診断の送信上限です。時間を置いてください。",{},3600);
      run(this.db,"insert into diagnostic_rate values (?,'global',1) on conflict(bucket,scope) do update set count=count+1",bucket);
      this.prune();
      const fingerprint = diagnosticFingerprint(input);
      const group = get<{fingerprint:string}>(this.db,"select fingerprint from diagnostic_groups where fingerprint=?",fingerprint);
      if (!referenceOnly(input) && !group && (get<{n:number}>(this.db,"select count(*) n from diagnostic_groups")?.n ?? 0)>=500) throw new ApiError("rate_limited","診断の種類数の上限です。",{},3600);
      // 参考の診断は生の行だけに残し、修理の件（group）には一切触れない（フラジャイルと合意 2026-11-21。BugHubは件の変化で開き直すため）。
      const counted = referenceOnly(input) ? undefined : get<{ occurrence_count: number }>(this.db,
        "insert into diagnostic_groups (fingerprint,severity,message_template,occurrence_count,first_seen,last_seen,status,payload) values (?,?,?,1,?,?,'open',?) on conflict(fingerprint) do update set severity=excluded.severity,occurrence_count=occurrence_count+1,last_seen=excluded.last_seen,status='open',payload=excluded.payload,resolved_at=null,resolution_note=null returning occurrence_count",
        fingerprint,severity(input),`${input.module}.${input.code}: ${input.diagnostic_log.operation} (${input.device_type})`,at,at,payload);
      run(this.db,"insert into diagnostic_receipts values (?,?,?)",input.event_id,digest,at);
      const receipt = get<{ id: number }>(this.db,"insert into diagnostics (event_id,received_at,payload,payload_hash,fingerprint,severity) values (?,?,?,?,?,?) returning id",input.event_id,at,payload,digest,fingerprint,severity(input))!;
      if (counted) {
        run(this.db,"insert or ignore into diagnostic_group_evidence (fingerprint,generation,base_count) values (?,lower(hex(randomblob(16))),?)",
          fingerprint,counted.occurrence_count - 1);
        run(this.db,"insert into diagnostic_counted_receipts (fingerprint,ordinal,receipt_id) values (?,?,?)",
          fingerprint,counted.occurrence_count,receipt.id);
      }
      this.prune();
      this.perUser.counts.set(userId, mine + 1);
      return {event_id:input.event_id,accepted:true,duplicate:false};
    });
  }
}
export async function readDiagnostic(request: Request) {
  if ((request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") throw new ApiError("unsupported_type","application/json を指定してください。");
  const bytes = await readLimited(request.body,16*1024);
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { throw new ApiError("validation_failed","診断はJSONで送ってください。"); }
  return diagnosticSchema.parse(raw);
}
export function privateAddress(address: string) {
  const a = address.replace(/^::ffff:/,"");
  if (isIP(a) === 4) { const [x,y] = a.split(".").map(Number); return x === 10 || (x === 172 && y! >=16 && y! <=31) || (x ===192 && y ===168) || x ===127; }
  return a === "::1" || (isIP(a) === 6 && /^(fc|fd)/i.test(a));
}
/** Authorization ヘッダーが管理の鍵に合うか。token は生の値、sha256 は鍵の SHA-256（16進）で、どちらかが合えば通す。鍵そのものをサーバーに置かない形が後者。 */
export function adminAuthorized(auth: string, token?: string, sha256?: string) {
  if (token) {
    const expected = Buffer.from(`Bearer ${token}`), supplied = Buffer.from(auth);
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return true;
  }
  if (sha256 && /^[0-9a-f]{64}$/i.test(sha256) && auth.startsWith("Bearer ")) {
    return timingSafeEqual(createHash("sha256").update(auth.slice(7)).digest(), Buffer.from(sha256, "hex"));
  }
  return false;
}

const deltaCursorSchema = z.strictObject({
  fingerprint: z.string(), generation: z.string(), fromCount: nonnegative, toCount: nonnegative,
  receivedAt: z.string(), id: nonnegative,
});
type DeltaCursor = z.infer<typeof deltaCursorSchema>;
const deltaPageSize = 500;
const signDeltaCursor = (body: string, key: string) =>
  createHmac("sha256", key).update("diagnostic-delta:").update(body).digest();

function readDeltaCursor(cursor: string, key: string): DeltaCursor | undefined {
  if (!/^[a-zA-Z0-9_-]{1,768}\.[a-f0-9]{64}$/.test(cursor)) return;
  const [body, signature] = cursor.split(".") as [string, string];
  if (!timingSafeEqual(signDeltaCursor(body, key), Buffer.from(signature, "hex"))) return;
  try { return deltaCursorSchema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString())).data; }
  catch { return; }
}

function countedDelta(db: Db, fingerprint: string, fromCount: number, generation: string | undefined,
  cursor: string | undefined, cursorKey: string) {
  return tx(db, () => {
    const group = get<{ occurrence_count: number; generation: string | null; base_count: number | null }>(db,
      "select g.occurrence_count,e.generation,e.base_count from diagnostic_groups g left join diagnostic_group_evidence e using(fingerprint) where g.fingerprint=?",
      fingerprint);
    const oldest = get<{ at: string | null }>(db, "select min(received_at) as at from diagnostics where fingerprint=?", fingerprint)?.at ?? null;
    const currentCount = group?.occurrence_count ?? 0;
    const previous = cursor === undefined ? undefined : readDeltaCursor(cursor, cursorKey);
    const upper = previous?.toCount ?? currentCount;
    const response = {
      fingerprint, group_generation: group?.generation ?? null, group_count: upper, from_count: fromCount,
      complete: false, reason: "ok", next_cursor: null, oldest_retained_at: oldest, rows: [],
    };
    if (cursor !== undefined && (!previous || previous.fingerprint !== fingerprint || previous.generation !== generation ||
      previous.generation !== group?.generation || previous.fromCount !== fromCount || upper > currentCount)) {
      return { ...response, reason: "cursor_expired" };
    }
    if (!generation || group?.generation !== generation || group.base_count === null || fromCount < group.base_count || fromCount > upper) {
      return { ...response, reason: "ambiguous" };
    }
    // The ordinal is unique within this generation. Equality proves that no counted receipt in the interval was lost.
    const range = "e.fingerprint=? and e.ordinal>? and e.ordinal<=?";
    const bounds = [fingerprint, fromCount, upper] as const;
    const present = get<{ count: number }>(db, `select count(*) as count from diagnostic_counted_receipts e where ${range}`, ...bounds)!.count;
    if (present !== upper - fromCount) return { ...response, reason: "pruned" };
    const page = all<{ id: number; received_at: string; payload: string }>(db,
      `select d.id,d.received_at,d.payload from diagnostic_counted_receipts e join diagnostics d on d.id=e.receipt_id
       where ${range} ${previous ? "and (d.received_at,d.id) > (?,?)" : ""}
       order by d.received_at,d.id limit ?`,
      ...bounds, ...(previous ? [previous.receivedAt,previous.id] : []), deltaPageSize + 1);
    const rows = [];
    for (const row of page.slice(0, deltaPageSize)) {
      const payload = JSON.parse(row.payload) as Diagnostic;
      const version = /^(\d+\.\d+\.\d+)\((\d+)\)$/.exec(payload.app_version);
      const occurred = Date.parse(payload.occurred_at);
      if (!version || !Number.isFinite(occurred)) return { ...response, reason: "ambiguous" };
      rows.push({ id: row.id, received_at: row.received_at, occurred_at: new Date(occurred).toISOString(),
        marketing_version: version[1]!, build: version[2]!, platform: payload.device_type,
        operation: payload.diagnostic_log.operation, trigger: payload.diagnostic_log.trigger ?? null });
    }
    if (page.length <= deltaPageSize) return { ...response, complete: true, rows };
    const last = page[deltaPageSize - 1]!;
    const body = Buffer.from(JSON.stringify({ fingerprint, generation, fromCount, toCount: upper,
      receivedAt: last.received_at, id: last.id })).toString("base64url");
    return { ...response, next_cursor: `${body}.${signDeltaCursor(body, cursorKey).toString("hex")}`, rows };
  });
}

export function diagnosticsAdmin(diagnostics: Diagnostics, token?: string, tokenSha256?: string) {
  const app = new Hono();
  app.use("*",async(c,next)=>{
    c.header("Cache-Control","no-store");
    let remote = "";
    try { remote = getConnInfo(c).remote.address ?? ""; } catch { /* no socket: deny */ }
    const host = new URL(c.req.url).hostname.replace(/^\[|\]$/g,"");
    if (!privateAddress(remote) || !privateAddress(host) || ["cf-ray","cf-connecting-ip","forwarded","x-forwarded-for","x-forwarded-host"].some(h=>c.req.header(h)!==undefined)) return c.json({error:"LAN only"},403);
    const auth = c.req.header("authorization") ?? "";
    if (!adminAuthorized(auth, token, tokenSha256)) return c.json({error:"unauthorized"},401);
    await next();
  });
  app.get("/logs",c=>{
    diagnostics.prune();
    const status = c.req.query("status") ?? "all";
    if (!["all","open","resolved"].includes(status)) throw new ApiError("validation_failed","status が正しくありません。");
    const limit = z.coerce.number().int().min(1).max(500).parse(c.req.query("limit") ?? "500");
    const includeGeneration = c.req.query("include_group_generation") === "1";
    const rows = all<{fingerprint:string;severity:string;message_template:string;occurrence_count:number;last_seen:string;status:string;payload:string;group_generation:string|null}>(
      diagnostics.db,`select g.*, e.generation as group_generation from diagnostic_groups g left join diagnostic_group_evidence e using(fingerprint) ${status === "all" ? "" : "where g.status=?"} order by g.last_seen desc,g.fingerprint limit ?`,
      ...(status === "all" ? [limit] : [status,limit]));
    return c.json(rows.map(r=>{
      const p = JSON.parse(r.payload) as Diagnostic;
      const manual = get<InvestigationRow>(diagnostics.db,"select summary,evidence,updated_at from diagnostic_investigations where fingerprint=?",r.fingerprint);
      const source = assessmentNote(p,r.last_seen);
      const note = manual ? investigationOf(manual) : source;
      if (manual && source && note) {
        if (note.summary.length + source.summary.length + 2 <= 4000) note.summary += `\n\n${source.summary}`;
        else if (note.evidence.length < 20) note.evidence.push(p.diagnostic_log.impact_assessment!.summary);
        if (note.evidence.length < 20) note.evidence.push(source.evidence[0]!);
        note.updated_at = note.updated_at > source.updated_at ? note.updated_at : source.updated_at;
      }
      return {fingerprint:r.fingerprint,severity:r.severity,message_template:diagnosticReportSummary(p),occurrence_count:r.occurrence_count,last_seen:r.last_seen,status:r.status,module:`${p.module}.${p.device_type}`,category:p.code,app_version:p.app_version,diagnostic_log:JSON.stringify(p.diagnostic_log),diagnostic_log_version:p.app_version,diagnostic_log_received_at:r.last_seen,diagnostic_context:{diagnostic_schema_version:1,device_type:p.device_type,os_version:p.os_version,occurred_at:p.occurred_at,event_id:p.event_id,...p.diagnostic_log},...(note ? {investigation: note} : {}),...(includeGeneration ? {group_generation: r.group_generation} : {})};
    }));
  });
  app.get("/logs/:fingerprint/occurrences",c=>{
    const fingerprint = z.string().regex(/^[a-f0-9]{64}$/).parse(c.req.param("fingerprint"));
    const afterCount = z.string().regex(/^\d+$/).transform(Number).pipe(nonnegative).parse(c.req.query("after_count"));
    return c.json(countedDelta(diagnostics.db, fingerprint, afterCount, c.req.query("group_generation"),
      c.req.query("cursor"), c.req.header("authorization")!));
  });
  app.patch("/logs/:fingerprint/investigation",async c=>{
    const fingerprint = z.string().regex(/^[a-f0-9]{64}$/).parse(c.req.param("fingerprint"));
    if ((c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json") throw new ApiError("unsupported_type","application/json を指定してください。");
    const bytes = await readLimited(c.req.raw.body,96*1024);
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString("utf8")); } catch { throw new ApiError("validation_failed","JSONを送ってください。"); }
    const input = investigationInputSchema.parse(raw);
    const investigation = tx(diagnostics.db,()=>{
      if (!get(diagnostics.db,"select fingerprint from diagnostic_groups where fingerprint=?",fingerprint)) throw new ApiError("not_found","診断がありません。");
      const updated_at = new Date().toISOString();
      run(diagnostics.db,"insert into diagnostic_investigations (fingerprint,summary,evidence,updated_at) values (?,?,?,?) on conflict(fingerprint) do update set summary=excluded.summary,evidence=excluded.evidence,updated_at=excluded.updated_at",fingerprint,input.summary,JSON.stringify(input.evidence),updated_at);
      return { ...input, updated_at };
    });
    return c.json({ fingerprint, investigation });
  });
  for (const action of ["resolve","reopen"] as const) app.post(`/logs/${action}`,async c=>{
    const bytes = await readLimited(c.req.raw.body,4096);
    let raw: unknown;
    try { raw = JSON.parse(bytes.toString("utf8")); } catch { throw new ApiError("validation_failed","JSONを送ってください。"); }
    const p = z.strictObject({fingerprint:z.string().regex(/^[a-f0-9]{64}$/),...(action === "resolve" ? {note:z.string().max(1000).optional()} : {})}).parse(raw);
    const group = get<{status:string}>(diagnostics.db,"select status from diagnostic_groups where fingerprint=?",p.fingerprint);
    if (!group) throw new ApiError("not_found","診断がありません。");
    if (action === "resolve" && group.status !== "resolved") run(diagnostics.db,"update diagnostic_groups set status='resolved',resolved_at=?,resolution_note=? where fingerprint=?",new Date().toISOString(),"note" in p && typeof p.note === "string" ? p.note : null,p.fingerprint);
    if (action === "reopen") run(diagnostics.db,"update diagnostic_groups set status='open',resolved_at=null,resolution_note=null where fingerprint=?",p.fingerprint);
    return c.json({fingerprint:p.fingerprint,status:action === "resolve" ? "resolved" : "open"});
  });
  return app;
}
