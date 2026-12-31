import { LOCALES } from "./locales.ts";
import { requestLocale } from "./locale.ts";
import "./catalogs.ts";
import { Diagnostics, diagnosticsAdmin, readDiagnostic } from "./diagnostics.ts";
import { onboarding } from "./onboarding.ts";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z, ZodError } from "zod";
import type { Accounts } from "./accounts.ts";
import { type Attachment, type Attachments, MAX_FILE_BYTES, contentDisposition, mediaType, readLimited } from "./attachments.ts";
import { type Db, get, run, tx } from "./db.ts";
import { ApiError } from "./errors.ts";
import type { EventHub, UserEvent } from "./events.ts";
import { Decisions, amendSchema, answerSchema, createSchema, routeSchema, secretCreateSchema } from "./decisions.ts";
import { now } from "./ids.ts";
import { type RemoteMcpOptions, remoteMcpHandler } from "./remote-mcp.ts";
import { OAuth, OAuthError } from "./oauth.ts";
import { vaultOf } from "./seal.ts";
import { getConnInfo } from "@hono/node-server/conninfo";
import { rateLimiter } from "./lb.ts";
import { type AppKeyholes, KeyholeError, SIGNED_HEADER } from "./keyholes.ts";
import { exportAccount } from "./export.ts";
import { type AppLinks, appleAppSiteAssociation, assetLinks } from "./applinks.ts";

export type Services = { db: Db; accounts: Accounts; decisions: Decisions; events: EventHub; publicUrl: string; diagnosticsAdminToken?: string; diagnosticsAdminTokenSha256?: string; attachments?: Attachments; appleAudiences?: string[]; googleAudiences?: string[]; webLogin?: { google_client_id?: string; apple_services_id?: string }; remoteMcp?: RemoteMcpOptions; oauth?: OAuth; shutdown?: AbortSignal; peerChannel?: { forgetAccount(k: string): void; connectionRemoved(k: string, connectionId: string): void }; appLinks?: AppLinks; keyholes?: AppKeyholes };

const PARENT_REQUIRED = "AIとの接続は、親端末（iPhone・iPad・Mac・Android）のアプリでQRコードを読み取って承認してください。";

/** 登録クライアント（BellTeamなど）のsessionが通れる `/v1` の経路。ここに無いものは403。 */
const CLIENT_ROUTES: [string, RegExp][] = [
  ["GET", /^\/decisions$/],
  ["GET", /^\/decisions\/[^/]+$/],
  ["POST", /^\/decisions\/[^/]+\/(answer|hold|unhold)$/],
  // v0.56: BellTeam creates, withdraws and takes back a secret-entry card (the handlers refuse everything else).
  ["POST", /^\/decisions$/],
  ["POST", /^\/decisions\/[^/]+\/(cancel|secret\/take)$/],
  ["GET", /^\/decisions\/[^/]+\/attachments\/[^/]+$/],
  // One delivery per answer: BellTeam claims an answer before relaying it, then reports.
  ["POST", /^\/decisions\/[^/]+\/carry$/],
  ["GET", /^\/events$/],
  ["GET", /^\/me$/],
];

/** /events を Last-Event-ID なしで張った時に流す直近の幅。知らせは一覧を取り直す合図なので、古い履歴は要らない。 */
const FRESH_CONNECT_WINDOW_MS = 60_000;

/** 410 を返す廃止した入口。 */
const LEGACY_ROUTES = [
  "/v1/auth/apple", "/v1/auth/google", "/v1/auth/link", "/v1/auth/apple/web/start", "/v1/auth/google/web/start", "/auth/apple/callback", "/auth/google/callback",
  "/v1/billing/appstore/verify", "/v1/billing/play/verify", "/v1/appstore/notifications", "/v1/play/notifications",
];

/** 回数制限の単位（接続元）。前段の中継が付ける X-Forwarded-For の最後（中継が見た相手）か、直の接続元。メモリだけで使い、保存もログにも出さない。 */
function clientKey(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded) return forwarded.split(",").at(-1)!.trim();
  try { return getConnInfo(c).remote.address ?? ""; } catch { return ""; }
}

/** Body cap of /v1/keys/* and of every signed /v1 request but the attachment upload, checked before the signature (local-form.md "Edge limits"). */
const KEYS_BODY_MAX = 16 * 1024;
/** The one signed route whose body is a file: it keeps the file cap. */
const SIGNED_UPLOAD = /^\/v1\/decisions\/[^/]+\/attachments$/;

/** The library's KeyholeRequest: the path with query exactly as the device sent it (Node's raw url when served by Node), and the raw body bytes. */
function keyholeRequest(c: Context, body: Uint8Array) {
  const incoming = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
  const url = new URL(c.req.url);
  return { method: c.req.method, path: incoming ?? `${url.pathname}${url.search}`, headers: c.req.raw.headers, body };
}

/** The request's `input_mode`, read from a copy so the route can still parse the body itself (undefined when absent or not JSON). */
async function peekInputMode(c: Context): Promise<unknown> {
  try { return (JSON.parse(await c.req.raw.clone().text()) as { input_mode?: unknown }).input_mode; } catch { return undefined; }
}

/** Reads the raw body once for the signed-request check and puts the same bytes back on the request, so the route reads it as before. */
async function takeBody(c: Context, limit: number, message: string): Promise<Uint8Array> {
  const raw = c.req.raw;
  if (!raw.body) return new Uint8Array();
  if (Number(raw.headers.get("content-length") ?? 0) > limit) throw new ApiError("too_large", message);
  const bytes = await readLimited(raw.body, limit).catch((error: unknown) => { throw error instanceof ApiError && error.code === "too_large" ? new ApiError("too_large", message) : error; });
  c.req.raw = new Request(raw.url, { method: raw.method, headers: raw.headers, body: new Uint8Array(bytes), signal: raw.signal });
  return new Uint8Array(bytes);
}

const STATUSES = ["pending", "held", "answered", "cancelled"] as const;
const HEARTBEAT_MS = 25_000;
/** 次の知らせ・切断・停止の合図か、ping の時刻まで待つ。起こされたら時計を片付ける。 */
function untilWake(shutdown: AbortSignal | undefined, arm: (resume: () => void) => void) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, HEARTBEAT_MS);
    const resume = () => { clearTimeout(timer); resolve(); };
    arm(resume);
    if (shutdown?.aborted) resume();
  });
}

function bearer(c: Context): string | undefined {
  const header = c.req.header("authorization");
  return header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  let raw: unknown = {};
  const text = await c.req.text();
  if (text) {
    try { raw = JSON.parse(text); } catch { throw new ApiError("validation_failed", "本文がJSONではありません。"); }
  }
  return schema.parse(raw);
}

/** Writes with the same key run one after another (the change and the record of its first answer are one step for that key). */
const idempotencyChain = new Map<string, Promise<unknown>>();

/**
 * 書き込みの冪等キー。同じキーの要求は順に処理し、変更と初回応答の記録の間に同じキーの別の要求を入れない。
 * The saved answer can carry request content, so it is sealed (context "idempotency|<key>") when the server has a window; it goes after a day
 * or with its request's content (Decisions.sweepContent).
 */
async function idempotent(c: Context, services: Services, userId: string, fn: () => unknown) {
  const key = c.req.header("idempotency-key");
  if (!key) return respond(c, services, userId, undefined, fn);
  const slot = `${userId}\n${key}`;
  const previous = idempotencyChain.get(slot) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => respond(c, services, userId, key, fn));
  idempotencyChain.set(slot, next);
  try { return await next; } finally { if (idempotencyChain.get(slot) === next) idempotencyChain.delete(slot); }
}

async function respond(c: Context, services: Services, userId: string, key: string | undefined, fn: () => unknown) {
  const route = `${c.req.method} ${c.req.path}`;
  const vault = vaultOf(services.db);
  if (key) {
    const saved = get<{ route: string; status: number; body: string | Uint8Array; sealed_set: string | null }>(services.db, "select route, status, body, sealed_set from idempotency where user_id = ? and key = ?", userId, key);
    if (saved) {
      if (saved.route !== route) throw new ApiError("validation_failed", "同じIdempotency-Keyが別の操作に使われています。");
      const text = (await vault.open(saved.sealed_set ?? userId, `idempotency|${key}`, saved.body)) ?? "";
      return c.body(text, saved.status as 200, { "content-type": "application/json" });
    }
  }
  let status = 200;
  let payload: unknown;
  try {
    payload = await fn();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status >= 500 || error.code === "rate_limited") throw error;
    status = error.status;
    payload = error.body(requestLocale(c.req.header("Accept-Language")));
  }
  const text = JSON.stringify(payload);
  // Without a window no request content can have been written (those routes refuse with 503), so the answer is kept as it is.
  if (key) {
    const body = vault.ready ? await vault.seal(userId, `idempotency|${key}`, text) : text;
    run(services.db, "insert or replace into idempotency (user_id, key, route, status, body, created_at, sealed_set) values (?, ?, ?, ?, ?, ?, ?)", userId, key, route, status, body, now(), vault.ready ? userId : null);
  }
  return c.body(text, status as 200, { "content-type": "application/json" });
}

/** 添付の中身を返す。ブラウザで開かれても実行されないよう、ダウンロード扱いにして中身の推測を止める。 */
function fileResponse(c: Context, meta: Attachment, data: Buffer) {
  return c.body(new Uint8Array(data), 200, {
    "content-type": meta.content_type,
    "content-length": String(data.length),
    "content-disposition": contentDisposition(meta.name),
    "etag": `"${meta.sha256}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  });
}

export function createApp(services: Services, options: { staticHandler?: (c: Context) => Response | Promise<Response> } = {}) {
  const { accounts, decisions, events } = services;
  const files = () => {
    if (!services.attachments) throw new ApiError("not_found", "このサーバーでは添付を使えません。");
    return services.attachments;
  };
  /** 消した行のファイルを片付ける。失敗しても操作そのものは済んでいるので、記録だけ残す。 */
  const sweep = () => { try { services.attachments?.gc(); } catch (error) { console.error(error); } };
  const app = new Hono();

  app.onError((error, c) => {
    const locale = requestLocale(c.req.header("Accept-Language"));
    c.header("Content-Language", locale);
    c.header("Vary", "Accept-Language");
    if (error instanceof ApiError) {
      if (error.retryAfter) c.header("Retry-After", String(error.retryAfter));
      return c.json(error.body(locale), error.status as 400);
    }
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
      return c.json(new ApiError("validation_failed", `入力が正しくありません。${where}${issue?.message ?? ""}`).body(locale), 400);
    }
    console.error(error);
    return c.json(new ApiError("internal", "サーバーで問題が起きました。時間を置いて試してください。").body(locale), 500);
  });

  // Mount the library’s keyhole routes before the /v1 device check so a key can reach start and accept before joining.
  const keyholes = services.keyholes;
  // Signed /v1 requests per source (a device's normal traffic; the cheaper checks before the signature).
  const allowSigned = rateLimiter(240, 60_000);
  // 廃止した入口（旧いログイン・ストアの購入照合と通知）。古いアプリには 410 を返す。
  for (const path of LEGACY_ROUTES) app.post(path, () => { throw new ApiError("gone", "この入口はもう使えません。アプリを新しい版にしてください。"); });
  if (keyholes) {
    const allow = rateLimiter(30, 60_000);
    app.all("/v1/keys/:route{start|accept|admit|others|leave|me|recovery|recover}", async (c) => {
      if (!allow(clientKey(c))) throw new ApiError("rate_limited", "回数が多すぎます。少し待ってから試してください。", {}, 60);
      return keyholes.handle(keyholeRequest(c, await takeBody(c, KEYS_BODY_MAX, "本文は16KBまでです。")));
    });
  }

  const diagnostics = new Diagnostics(services.db);
  app.route("/api/admin",diagnosticsAdmin(diagnostics,services.diagnosticsAdminToken,services.diagnosticsAdminTokenSha256));

  app.get("/healthz", (c) => c.json({ ok: true }));

  // アプリのリンクの宣言（設定がある時だけ。無ければ404。リダイレクトしない）。
  const wellKnown = (body: unknown) => (c: Context) => {
    if (!body) throw new ApiError("not_found", "このサーバーではアプリのリンクを設定していません。");
    return c.body(JSON.stringify(body), 200, { "content-type": "application/json", "cache-control": "public, max-age=3600" });
  };
  app.get("/.well-known/assetlinks.json", wellKnown(services.appLinks && assetLinks(services.appLinks)));
  app.get("/.well-known/apple-app-site-association", wellKnown(services.appLinks && appleAppSiteAssociation(services.appLinks)));

  // ================= アプリ・Web版 =================
  // Web版のログインボタンに要る公開の値（秘密ではない）。設定が無ければボタンは出ない。library_login はライブラリのQRログインを使うサーバーだけ true。
  // peer_channel: /pc/v1 が置かれている（コネクタは、これと鍵の登録がそろった時だけ peer-channel の道を使う。c8c）。
  app.get("/v1/auth/config", (c) => c.json({
    ...(services.webLogin ?? {}),
    library_login: false,
    peer_channel: !!services.peerChannel,
    ...(keyholes && { recovery_audiences: { apple: services.appleAudiences ?? [], google: services.googleAudiences ?? [] } }),
  }));
  const v1 = new Hono<{ Variables: { userId: string; clientName: string | undefined; clientSessionId: string | undefined; keyhole: string | undefined; role: "parent" | "child" | undefined } }>();
  v1.use("*", async (c, next) => {
    const path = c.req.path.slice("/v1".length);
    // The new form: a request signed with the device's library key -> the entry is the account. No paid gate: the paid check is on each device.
    // Calls per source and the body cap come before the signature check, so strangers cannot fill the used-number records.
    if (keyholes && c.req.header(SIGNED_HEADER) !== undefined) {
      if (!allowSigned(clientKey(c))) throw new ApiError("rate_limited", "回数が多すぎます。少し待ってから試してください。", {}, 60);
      const upload = c.req.method === "POST" && SIGNED_UPLOAD.test(c.req.path);
      const request = keyholeRequest(c, await takeBody(c, upload ? MAX_FILE_BYTES : KEYS_BODY_MAX, upload ? "1つのファイルは20MBまでです。" : "本文は16KBまでです。"));
      let who: { entry: string; key: string; role: "parent" | "child" };
      try {
        // verify and the users row on the same chain as the library's changes: the entry is still current when its row is written.
        who = await keyholes.entries.serial(async () => {
          const found = await keyholes.verify(request);
          keyholes.entries.signedIn(found.entry);
          return found;
        });
      } catch (error) {
        if (error instanceof KeyholeError) return c.json(error.body(), error.status as 401);
        throw error;
      }
      c.set("userId", who.entry);
      c.set("keyhole", who.key);
      c.set("role", who.role);
      return next();
    }
    const auth = accounts.authenticate(bearer(c));
    // 鍵穴モードの時、署名なし Bearer は登録クライアントの session（BellTeam）だけ。旧いログインの session は使えない。
    if (keyholes && !auth.client) throw new ApiError("unauthorized", "ログインの期限が切れました。もう一度ログインしてください。");
    if (auth.client) {
      // 登録クライアントのsessionが通れるのは許可表の経路だけ（docs/bellteam-client.md）。ログインのsessionは制限しない。
      if (!CLIENT_ROUTES.some(([method, p]) => method === c.req.method && p.test(path))) throw new ApiError("forbidden", "この許可では、このAPIは使えません。");
      if (path !== "/me") accounts.assertContract(auth.userId);
    }
    c.set("userId", auth.userId);
    c.set("clientSessionId", auth.sessionId);
    c.set("clientName", auth.client);
    await next();
  });

  v1.post("/diagnostics",async c=>c.json(diagnostics.accept(c.get("userId"),await readDiagnostic(c.req.raw),c.req.header("idempotency-key")),202));

  v1.get("/decisions", async (c) => {
    const statuses = (c.req.query("status") ?? "pending,held").split(",").map((s) => s.trim()).filter(Boolean);
    if (!statuses.length || statuses.some((s) => !STATUSES.includes(s as (typeof STATUSES)[number]))) throw new ApiError("validation_failed", "status が正しくありません。");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
    const cursor = Math.max(Number(c.req.query("cursor") ?? 0) || 0, 0);
    return c.json(await decisions.list(c.get("userId"), statuses, limit, cursor));
  });
  v1.delete("/decisions", async (c) => {
    const statuses = (c.req.query("status") ?? "").split(",").sort().join(",");
    if (statuses !== "answered,cancelled") throw new ApiError("validation_failed", "消せるのは履歴（回答済み・取り下げ）だけです（status=answered,cancelled）。");
    const res = await idempotent(c, services, c.get("userId"), () => decisions.deleteClosed(c.get("userId")));
    sweep();
    return res;
  });
  v1.get("/decisions/:id", async (c) => c.json(await decisions.view(decisions.forUser(c.get("userId"), c.req.param("id")))));
  // A device stored the decided request in its own history (storage-lifecycle.md "Sealed content"). Signed requests only: the device is its keyhole.
  v1.post("/decisions/:id/stored", (c) => {
    const keyhole = c.get("keyhole");
    if (!keyhole) throw new ApiError("forbidden", "端末の鍵で署名した要求が要ります。アプリを新しい版にしてください。");
    return c.json(decisions.stored(c.get("userId"), c.req.param("id"), keyhole));
  });
  // v0.56 secret cards: only a registered client session (BellTeam) creates, withdraws and takes; a signed device only answers.
  const clientCreator = (userId: string, client: string | undefined) => {
    if (client !== "bellteam") throw new ApiError("forbidden", "この操作はBellTeamの接続だけに許可されています。");
    return { id: `client:${client}`, user_id: userId, label: client, os: null };
  };
  v1.post("/decisions", async (c) => {
    const conn = clientCreator(c.get("userId"), c.get("clientName"));
    if (await peekInputMode(c) !== "secret") throw new ApiError("forbidden", "この許可で出せるのは、秘密入力の申請（input_mode: \"secret\"）だけです。");
    const input = await body(c, secretCreateSchema);
    // The create payload carries no secret, so the idempotency cache holds none (secret/take stays unwrapped).
    return idempotent(c, services, c.get("userId"), async () => {
      const row = await decisions.createSecret(conn, input, "bellteam", "remote");
      return { id: row.id, status: row.status, version: row.version, created_at: row.created_at };
    });
  });
  v1.post("/decisions/:id/cancel", async (c) => {
    const input = await body(c, z.object({ reason: z.enum(["submitted_externally", "cancelled_externally"]).optional() }));
    const view = await decisions.cancelSecretByCreator(clientCreator(c.get("userId"), c.get("clientName")), c.req.param("id"), input.reason);
    sweep();
    return c.json(view);
  });
  v1.post("/decisions/:id/carry", async (c) => {
    if (c.get("clientName") !== "bellteam") throw new ApiError("forbidden", "この操作はBellTeamの接続だけに許可されています。");
    const { state } = await body(c, z.object({ state: z.enum(["claim", "delivered", "failed"]) }));
    return c.json(decisions.carry(c.get("userId"), c.req.param("id"), state));
  });
  v1.post("/decisions/:id/secret/take", async (c) => {
    // Never through idempotent(): a replayed reply would keep the secret.
    const secret = await decisions.takeSecret(clientCreator(c.get("userId"), c.get("clientName")), c.req.param("id"));
    c.header("cache-control", "no-store");
    return c.json({ secret });
  });
  v1.post("/decisions/:id/answer", async (c) => {
    const input = await body(c, answerSchema);
    const res = await idempotent(c, services, c.get("userId"), () => decisions.answer(c.get("userId"), c.req.param("id"), input, requestLocale(c.req.header("Accept-Language"))));
    sweep();
    return res;
  });
  // 添付（api.md「添付（v0.23）」）。本文はファイルの中身そのまま。
  v1.post("/decisions/:id/attachments", async (c) => {
    const key = c.req.header("idempotency-key");
    if (!key || key.length > 200) throw new ApiError("validation_failed", "Idempotency-Key が要ります。");
    const data = await readLimited(c.req.raw.body, MAX_FILE_BYTES);
    return c.json(await files().upload(c.get("userId"), c.req.param("id"), { name: c.req.query("name") ?? "", contentType: mediaType(c.req.header("content-type")), idempotencyKey: key, data }));
  });
  v1.get("/decisions/:id/attachments", async (c) => c.json(await files().staged(c.get("userId"), c.req.param("id"))));
  v1.delete("/decisions/:id/attachments/:aid", (c) => c.json(files().removeStaged(c.get("userId"), c.req.param("id"), c.req.param("aid"))));
  v1.get("/decisions/:id/attachments/:aid", async (c) => {
    const file = await files().readForUser(c.get("userId"), c.req.param("id"), c.req.param("aid"));
    return fileResponse(c, file.meta, file.data);
  });
  v1.post("/decisions/:id/hold", (c) => idempotent(c, services, c.get("userId"), () => decisions.setHold(c.get("userId"), c.req.param("id"), true)));
  v1.post("/decisions/:id/unhold", (c) => idempotent(c, services, c.get("userId"), () => decisions.setHold(c.get("userId"), c.req.param("id"), false)));

  v1.get("/events", (c) => {
    const userId = c.get("userId");
    const clientSessionId = c.get("clientSessionId");
    const last = Number(c.req.header("last-event-id") ?? c.req.query("last_event_id") ?? 0) || 0;
    return streamSSE(c, async (stream) => {
      const queue: UserEvent[] = last ? events.since(userId, last) : events.recent(userId, FRESH_CONNECT_WINDOW_MS);
      let wake: (() => void) | null = null;
      const unsubscribe = events.subscribe(userId, (event) => { queue.push(event); wake?.(); });
      stream.onAbort(() => { unsubscribe(); wake?.(); });
      const stop = () => wake?.();
      services.shutdown?.addEventListener("abort", stop, { once: true });
      let sent = last;
      // 外された登録クライアントの流れは、次の心拍（25秒以内）で閉じる。
      const keyhole = c.get("keyhole");
      // A device whose keyhole was removed loses reach: checked on each heartbeat like a removed client session.
      const granted = () => (!clientSessionId || accounts.clientSessionActive(clientSessionId)) && (!keyhole || !!keyholes?.entries.holds(userId, keyhole));
      while (!stream.aborted && !services.shutdown?.aborted && granted()) {
        while (queue.length) {
          const event = queue.shift()!;
          if (event.id <= sent) continue;
          sent = event.id;
          await stream.writeSSE({ id: String(event.id), event: event.type, data: JSON.stringify(event.data) });
        }
        await untilWake(services.shutdown, (resume) => { wake = resume; });
        wake = null;
        if (!queue.length && !stream.aborted && !services.shutdown?.aborted) await stream.write(": ping\n\n");
      }
      // 停止の合図では、流れを正しく閉じて返す。利用側は切断でなく正常終了として再接続できる。
      services.shutdown?.removeEventListener("abort", stop);
      unsubscribe();
    });
  });

  v1.get("/connections", async (c) => c.json(await accounts.connections(c.get("userId"))));
  v1.delete("/connections/:id", (c) => idempotent(c, services, c.get("userId"), () => { accounts.revokeConnection(c.get("userId"), c.req.param("id")); services.peerChannel?.connectionRemoved(c.get("userId"), c.req.param("id")); return { ok: true }; }));

  v1.post("/tokens", async (c) => {
    // A token outlives the key that asked for it, so only a parent device issues one (local-form.md section 5), as for pairing claim.
    if (c.get("role") === "child") throw new ApiError("parent_required", PARENT_REQUIRED);
    const input = await body(c, z.object({ label: z.string().trim().min(1).max(100) }));
    // tokenは1回だけ返す。冪等の記録（返事の本文をDBに残す）には通さない。
    return c.json(await accounts.issueToken(c.get("userId"), input.label, services.publicUrl));
  });
  v1.get("/tokens", async (c) => c.json(await accounts.tokens(c.get("userId"))));
  v1.delete("/tokens/:id", (c) => idempotent(c, services, c.get("userId"), () => { accounts.revokeToken(c.get("userId"), c.req.param("id")); services.peerChannel?.connectionRemoved(c.get("userId"), c.req.param("id")); return { ok: true }; }));
  v1.post("/devices", async (c) => {
    const input = await body(c, z.object({
      platform: z.enum(["ios", "android"]),
      locale: z.enum(LOCALES).optional(),
      apns_token: z.string().min(1).max(400).optional(),
      apns_env: z.enum(["sandbox", "production"]).optional(),
      fcm_token: z.string().min(1).max(4096).optional(),
    }));
    return c.json(accounts.registerDevice(c.get("userId"), input, c.get("keyhole")));
  });
  v1.delete("/devices/:id", (c) => { accounts.removeDevice(c.get("userId"), c.req.param("id")); return c.json({ ok: true }); });
  v1.get("/onboarding", (c) => {
    const locale = requestLocale(c.req.header("Accept-Language"));
    c.header("Content-Language", locale); c.header("Cache-Control", "private, no-store");
    return c.json(onboarding(services.publicUrl, locale, c.get("role") === "child"));
  });

  v1.get("/pairing/lookup", (c) => c.json(accounts.lookupPairing(c.req.query("code") ?? "")));
  v1.post("/pairing/:id/claim", async (c) => {
    // Only a parent device approves an AI connection (local-form.md section 5); the old pass path is unchanged.
    if (c.get("role") === "child") throw new ApiError("parent_required", PARENT_REQUIRED);
    const input = await body(c, z.object({ confirm_client: z.string().max(40).optional() }));
    return idempotent(c, services, c.get("userId"), () => accounts.claimPairing(c.get("userId"), c.req.param("id"), input.confirm_client));
  });
  v1.post("/pairing/:id/reject", (c) => idempotent(c, services, c.get("userId"), () => { accounts.rejectPairing(c.get("userId"), c.req.param("id")); return { ok: true }; }));

  v1.get("/me", async (c) => c.json(await accounts.me(c.get("userId"), undefined, !!c.get("keyhole"))));
  // 自分のアカウントに保存している全ての写し。どの端末でも（契約が切れていても）取れる。
  v1.get("/me/export", async (c) => {
    const day = now().slice(0, 10).replaceAll("-", "");
    return c.body(await exportAccount(services, c.get("userId")), 200, {
      "content-type": "application/json", "content-disposition": `attachment; filename="approval-box-export-${day}.json"`, "cache-control": "private, no-store",
    });
  });
  v1.delete("/me", async (c) => {
    const userId = c.get("userId");
    // A signed request erases nothing here: keyholes are the library's, and a device leaves through the library's keys/leave. The entry's
    // content goes when the library reports the last keyhole gone (emptied) or after 90 days unused.
    if (c.get("keyhole")) throw new ApiError("conflict", "この端末のサインアウト（keys/leave）で消してください。最後の端末が抜けた時にサーバーの記録も消えます。");
    const ids = services.attachments?.userFileIds(userId) ?? [];
    tx(services.db, () => {
      accounts.deleteUser(userId);
      services.attachments?.eraseFiles(ids);
    });
    services.peerChannel?.forgetAccount(userId); // peer-channel の登録の写し（公開鍵だけ）も消し、その K の接続を閉じる
    return c.json({ ok: true });
  });
  v1.get("/me/settings", (c) => c.json(accounts.settings(c.get("userId"))));
  v1.patch("/me/settings", async (c) => {
    const input = await body(c, z.object({ retention_days: z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365)]) }));
    return c.json(accounts.updateSettings(c.get("userId"), input.retention_days));
  });
  v1.post("/auth/logout", (c) => { accounts.revokeSession(bearer(c)!); return c.json({ ok: true }); });

  // 知らないAPIのpathにWeb版のHTMLを返さない（アプリが形式不正として扱えるよう、JSONの404にする）。
  v1.all("*", () => { throw new ApiError("not_found", "そのAPIはありません。"); });
  app.route("/v1", v1);

  // ================= コネクタ（AI側）=================
  // 接続トークンを持たない端末に公開するのは、この2経路だけ。
  const pairing = new Hono();
  const allowPairing = rateLimiter(30, 60_000);
  pairing.post("/pairing", async (c) => {
    if (!allowPairing(clientKey(c))) throw new ApiError("rate_limited", "回数が多すぎます。少し待ってから試してください。", {}, 60);
    await takeBody(c, KEYS_BODY_MAX, "本文は16KBまでです。"); // cap before the JSON is parsed
    const input = await body(c, z.object({ device_name: z.string().trim().min(1).max(100), os: z.string().max(20).optional(), clients: z.array(z.string().max(40)).max(10).default([]), client: z.string().max(40).optional() }));
    return c.json(accounts.startPairing(input.device_name, input.os ?? null, input.clients, services.publicUrl, input.client));
  });
  pairing.get("/pairing/:id", async (c) => {
    const deadline = Date.now() + 25_000;
    for (;;) {
      const result = accounts.pollPairing(c.req.param("id"), c.req.header("x-poll-secret"));
      if (result.status !== "waiting" || Date.now() > deadline) return c.json(result);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  });
  app.route("/connector/v1", pairing);

  // 上の公開経路に一致しなかった要求は、未知の経路も含めて必ず認証する。
  const conn = new Hono<{ Variables: { conn: Awaited<ReturnType<Accounts["connectionByToken"]>> } }>();
  conn.use("*", async (c, next) => {
    c.set("conn", await accounts.connectionByToken(bearer(c)));
    await next();
  });
  const routeChannel = (c: Context) => c.req.query("channel_id") || undefined;

  conn.get("/connection", async (c) => c.json(await accounts.connectionInfo(c.get("conn"))));
  conn.delete("/connection", (c) => { const me = c.get("conn"); accounts.revokeConnection(me.user_id, me.id); services.peerChannel?.connectionRemoved(me.user_id, me.id); sweep(); return c.json({ ok: true }); });
  conn.put("/connection/clients", async (c) => {
    const input = await body(c, z.object({ clients: z.array(z.string().max(40)).max(10), os: z.string().max(20).optional() }));
    await accounts.updateConnectionClients(c.get("conn"), input.clients, input.os);
    return c.json(await accounts.connectionInfo(c.get("conn")));
  });
  conn.get("/decisions", async (c) => c.json({ items: await decisions.listMine(c.get("conn"), routeChannel(c)), check_token: decisions.issueCheckToken(c.get("conn")) }));
  conn.post("/request-images", async (c) => {
    const me = c.get("conn");
    accounts.assertCanUse(me.user_id);
    const data = await readLimited(c.req.raw.body, MAX_FILE_BYTES);
    return c.json(await files().uploadRequest(me, { name: c.req.query("name") ?? "image", contentType: mediaType(c.req.header("content-type")), data }));
  });
  conn.post("/decisions", async (c) => {
    if (await peekInputMode(c) === "secret") {
      accounts.assertCanUse(c.get("conn").user_id);
      const secretRow = await decisions.createSecret(c.get("conn"), await body(c, secretCreateSchema), c.get("conn").label, "connector");
      return c.json(decisions.toAi(secretRow, routeChannel(c)));
    }
    const input = await body(c, createSchema);
    accounts.assertCanUse(c.get("conn").user_id);
    const row = await decisions.create(c.get("conn"), input);
    return c.json(decisions.toAi(row, input.route?.channel_id));
  });
  conn.get("/decisions/:id", async (c) => c.json(
    c.req.query("purpose") === "wake"
      ? await decisions.aiView(c.get("conn"), c.req.param("id"), routeChannel(c))
      : await decisions.aiRead(c.get("conn"), c.req.param("id"), routeChannel(c)),
  ));
  conn.post("/decisions/:id/fetched", async (c) => {
    const row = decisions.forConnection(c.get("conn"), c.req.param("id"));
    decisions.markFetched(row);
    return c.json(await decisions.aiRead(c.get("conn"), row.id));
  });
  conn.post("/decisions/:id/resume", async (c) => c.json(await decisions.resume(c.get("conn"), c.req.param("id"), await body(c, routeSchema))));
  conn.post("/decisions/:id/amend", async (c) => {
    const result = await decisions.amend(c.get("conn"), c.req.param("id"), await body(c, amendSchema));
    sweep();
    return c.json(result);
  });
  conn.post("/decisions/:id/secret/take", async (c) => {
    const secret = await decisions.takeSecret(c.get("conn"), c.req.param("id"));
    c.header("cache-control", "no-store");
    return c.json({ secret });
  });
  conn.post("/decisions/:id/cancel", async (c) => {
    const input = await body(c, z.object({ reason: z.string().trim().min(1).max(500) }));
    const res = await decisions.cancel(c.get("conn"), c.req.param("id"), input.reason);
    sweep();
    return c.json(res);
  });
  conn.get("/decisions/:id/attachments/:aid", async (c) => {
    const row = decisions.forConnection(c.get("conn"), c.req.param("id"));
    const file = await files().readForAi(row.id, c.req.param("aid"));
    return fileResponse(c, file.meta, file.data);
  });
  conn.post("/setup-test", async (c) => {
    const input = await body(c, z.object({
      client: z.string().trim().min(1).max(40), os: z.string().max(20).optional(), session_label: z.string().trim().min(1).max(200),
      route: z.object({ channel_id: z.string().min(1).max(100), harness: z.string().min(1).max(20) }).optional(),
    }));
    return c.json(await decisions.startSetupTest(c.get("conn"), input.client, input.os, input.route, input.session_label));
  });
  // peer-channel の道（c8c）: 手元で通った接続テストの印だけ（中身・コードなし）。
  conn.post("/setup-test/verified", async (c) => {
    const input = await body(c, z.object({ client: z.string().trim().min(1).max(40), os: z.string().max(20).optional() }));
    return c.json(decisions.setupVerified(c.get("conn"), input.client, input.os));
  });
  conn.post("/setup-test/confirm", async (c) => {
    const input = await body(c, z.object({ decision_id: z.string(), code: z.string() }));
    return c.json(decisions.confirmSetupTest(c.get("conn"), input.decision_id, input.code));
  });
  conn.get("/deliveries", async (c) => c.json({ items: await decisions.pendingDeliveries(c.get("conn")) }));
  conn.post("/deliveries/:id", async (c) => {
    const input = await body(c, z.object({ state: z.enum(["delivered", "unknown", "failed"]), detail: z.string().max(1000).optional(), released: z.boolean().optional() }));
    return c.json(await decisions.reportDelivery(c.get("conn"), c.req.param("id"), input.state, input.detail, undefined, input.released));
  });
  conn.get("/stream", (c) => {
    const connection = c.get("conn");
    return streamSSE(c, async (stream) => {
      let pending = true;
      let wake: (() => void) | null = null;
      const unsubscribe = events.subscribeConnection(connection.id, () => { pending = true; wake?.(); });
      stream.onAbort(() => { unsubscribe(); wake?.(); });
      const stop = () => wake?.();
      services.shutdown?.addEventListener("abort", stop, { once: true });
      while (!stream.aborted && !services.shutdown?.aborted) {
        if (pending) {
          pending = false;
          await stream.writeSSE({ event: "deliveries", data: "{}" });
        }
        await untilWake(services.shutdown, (resume) => { wake = resume; });
        wake = null;
        if (!pending && !stream.aborted && !services.shutdown?.aborted) await stream.write(": ping\n\n");
      }
      services.shutdown?.removeEventListener("abort", stop);
      unsubscribe();
    });
  });
  conn.all("*", () => { throw new ApiError("not_found", "そのAPIはありません。"); });
  app.route("/connector/v1", conn);

  // ================= リモートMCPの認可（OAuth 2.1、docs/architecture/remote-mcp-oauth.md）=================
  const oauth = services.oauth ?? new OAuth(services.db, accounts, events, services.publicUrl);
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) app.get(path, (c) => c.json(oauth.resourceMetadata()));
  app.get("/.well-known/oauth-authorization-server", (c) => c.json(oauth.serverMetadata()));
  app.get("/oauth/authorize", async (c) => {
    // A browser tab, not an API call: the wait page says it in the reader's language.
    if (!allowPairing(clientKey(c))) return c.redirect(`${services.publicUrl}/oauth/wait#error=rate_limited`, 303);
    const result = await oauth.authorize(new URL(c.req.url).searchParams);
    c.header("cache-control", "no-store");
    if ("redirect" in result) return c.redirect(result.redirect, 303);
    // The Web client draws the error for this address; nothing is sent to the unproven redirect_uri.
    const page = options.staticHandler ? await options.staticHandler(c) : new Response("invalid authorization request");
    const headers = new Headers(page.headers);
    headers.set("cache-control", "no-store");
    headers.set("content-security-policy", "frame-ancestors 'none'");
    return new Response(page.body, { status: 400, headers });
  });
  const browserSecret = (c: Context) => c.req.header("x-request-secret") ?? "";
  app.get("/oauth/requests/:id", (c) => { c.header("cache-control", "no-store"); return c.json(oauth.status(c.req.param("id"), browserSecret(c))); });
  app.post("/oauth/requests/:id/cancel", (c) => { c.header("cache-control", "no-store"); return c.json(oauth.cancel(c.req.param("id"), browserSecret(c))); });
  // Never the Web client's HTML: the wait page reads these as JSON.
  app.all("/oauth/requests/*", () => { throw new ApiError("not_found", "その接続の要求は見つかりません。"); });
  // Only failed calls are counted, so a hosted client's valid refreshes from a shared address are never refused.
  const allowTokenFailure = rateLimiter(30, 60_000);
  app.post("/oauth/token", async (c) => {
    c.header("cache-control", "no-store");
    try {
      const bytes = await takeBody(c, KEYS_BODY_MAX, "本文は16KBまでです。");
      if (!(c.req.header("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) throw new OAuthError("invalid_request", "use application/x-www-form-urlencoded");
      return c.json(oauth.token(new URLSearchParams(new TextDecoder().decode(bytes))));
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      if (!allowTokenFailure(clientKey(c))) return c.json({ error: "slow_down", error_description: "too many failed token requests" }, 429, { "retry-after": "60" });
      return c.json({ error: error.code, error_description: error.message }, 400);
    }
  });

  // ================= リモートMCP（端末にコネクタを置けないAI）=================
  app.post("/mcp", remoteMcpHandler(accounts, decisions, oauth, services.remoteMcp));
  app.on(["GET", "DELETE"], "/mcp", (c) => c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405, { allow: "POST" }));

  if (options.staticHandler) app.get("*", options.staticHandler);
  return app;
}
