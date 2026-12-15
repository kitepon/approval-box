#!/usr/bin/env node
import { Diagnostics } from "./diagnostics.ts";
import { Apns, Fcm, Notifier, Waker } from "./push.ts";
import { serve } from "@hono/node-server";
import { createPrivateKey } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "hono";
import { Accounts, type BillingMode } from "./accounts.ts";
import { Attachments } from "./attachments.ts";
import { get, openDb } from "./db.ts";
import { ApiError } from "./errors.ts";
import { sealExisting, vaultOf } from "./seal.ts";
import { Decisions } from "./decisions.ts";
import { EventHub } from "./events.ts";
import { AppStore, appleRootCertificates } from "./appstore.ts";
import { Play } from "./play.ts";
import { createApp } from "./http.ts";
import { CallBridgeDeliverer, callBridgeSender, readHeaderFile } from "./callbridge.ts";
import { type PeerChannel, cloudflareTurn, createPeerChannel } from "./pc.ts";
import { parseAppLinks } from "./applinks.ts";
import { keySigner, moduleFetch, moduleSigner, type Signer } from "./auth-module.ts";
import { type AppKeyholes, createAppKeyholes, createEntries } from "./keyholes.ts";

const env = process.env;
const dataDir = resolve(env.APPROVAL_BOX_DATA ?? "data");
const port = Number(env.PORT ?? 8787);
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, "");
const billing: BillingMode = env.BILLING === "store" ? "store" : "off";

const db = openDb(join(dataDir, "approval-box.db"));
const events = new EventHub(db);
// 認証モジュール（unix ソケット）。AUTH_MODULE_SOCKET があり、鍵ごとの項目名（AUTH_ITEM_*、空なら使わない）があれば、その鍵はモジュールが署名し、サーバーは持たない。
// どちらも無ければ今まで通り環境の鍵で署名する。
const authSocket = (env.AUTH_MODULE_SOCKET ?? "").trim();
const moduleItem = (name: string, fallback: string) => (authSocket ? (env[name] ?? fallback).trim() : "");
// 鍵は *_FILE のファイルか、直接の値。
const secretValue = (name: string) => {
  const file = env[`${name}_FILE`];
  return (file && existsSync(file) ? readFileSync(file, "utf8") : env[name] ?? "").trim();
};
// 課金の対象外にするアカウント（運営者）。利用者IDをカンマで並べる。
const freeAccountIds = new Set((env.FREE_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const accounts = new Accounts(db, events, billing, freeAccountIds);
const decisions = new Decisions(db, events);
const attachments = new Attachments(db, join(dataDir, "attachments"));
// Sealed content (e02, docs/architecture/storage-lifecycle.md "Sealed content"). The window is the auth module (AUTH_MODULE_SOCKET) or ABX_DATA_KEY;
// without one new requests are refused with 503, since nothing is stored in plaintext. Rows from before are sealed in place before serving
// (retried every minute if the window failed). Every minute the decided content the devices stored goes; every hour the data keys rotate.
const vault = vaultOf(db);
let plaintextLeft = vault.ready;
const sealPlaintext = () => sealExisting(db, join(dataDir, "attachments")).then((counts) => {
  plaintextLeft = false;
  if (Object.values(counts).some(Boolean)) console.log(`approval-box-server: sealed existing rows (${Object.entries(counts).map(([table, n]) => `${table} ${n}`).join(", ")})`);
}, (error: unknown) => console.error(`approval-box-server: seal_existing_failed ${error instanceof ApiError ? error.code : "error"}; retried in a minute`));
if (!vault.ready) console.error(`approval-box-server: content_store_unavailable (${vault.problem}); new requests are refused with 503`);
else await sealPlaintext();
// Apply retention cutoffs on startup as well (f32: diagnostic_receipts 120d, events 24h) and compact any freed pages.
new Diagnostics(db).prune();
events.prune(1);
if ((get<{ freelist_count: number }>(db, "pragma freelist_count")?.freelist_count ?? 0) > 0) {
  db.exec("vacuum");
  db.exec("pragma wal_checkpoint(truncate)");
}
setInterval(() => {
  void (plaintextLeft ? sealPlaintext() : Promise.resolve())
    .then(() => decisions.sweepContent()).then((purged) => { if (purged) attachments.gc(); })
    .catch((error: unknown) => console.error(`approval-box-server: content_sweep_failed ${error instanceof ApiError ? error.code : "error"}`));
}, 60_000).unref();
setInterval(() => { void vault.sweep(join(dataDir, "attachments")).catch((error: unknown) => console.error(`approval-box-server: data_key_sweep_failed ${error instanceof ApiError ? error.code : "error"}`)); }, 3600_000).unref();

// Web版（packages/web のビルド結果）。APIでないGETは index.html を返し、画面の振り分けはWeb版が行う。
const here = fileURLToPath(new URL(".", import.meta.url));
const webRoot = [env.APPROVAL_BOX_WEB, join(here, "..", "public"), join(here, "..", "..", "web", "dist")].find((dir) => dir && existsSync(join(dir, "index.html")));
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json",
};
function staticHandler(c: Context) {
  if (!webRoot) return c.text("Web版がビルドされていません（npm run build -w packages/web）。", 404);
  const path = decodeURIComponent(new URL(c.req.url).pathname);
  const file = resolve(webRoot, `.${path}`);
  const inside = file.startsWith(resolve(webRoot) + sep);
  // /privacy・/support のような公開ページは、同じ名前の .html を返す（ログインもJSも要らない）。
  const page = inside && !extname(file) && existsSync(`${file}.html`) ? `${file}.html` : null;
  const target = page ?? (inside && existsSync(file) && extname(file) ? file : join(webRoot, "index.html"));
  const headers: Record<string, string> = { "content-type": types[extname(target)] ?? "application/octet-stream" };
  if (target.includes(`${sep}assets${sep}`)) headers["cache-control"] = "public, max-age=31536000, immutable";
  else headers["cache-control"] = "no-cache";
  return c.body(readFileSync(target), 200, headers);
}

// Sign in with Apple を受けるアプリの Bundle ID（Webの Services ID も足せる）。空なら /auth/apple は使えない。
const appleAudiences = (env.APPLE_AUDIENCES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// Googleのログインを受けるOAuthクライアントID（Web・iOS・Android）。空なら /auth/google は使えない。
const googleAudiences = (env.GOOGLE_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// Web版のボタンに使う値。Webのクライアントも受け先に入れる。
const webLogin = { ...(env.GOOGLE_WEB_CLIENT_ID ? { google_client_id: env.GOOGLE_WEB_CLIENT_ID } : {}), ...(env.APPLE_WEB_SERVICES_ID ? { apple_services_id: env.APPLE_WEB_SERVICES_ID } : {}) };
if (webLogin.google_client_id && !googleAudiences.includes(webLogin.google_client_id)) googleAudiences.push(webLogin.google_client_id);
if (webLogin.apple_services_id && !appleAudiences.includes(webLogin.apple_services_id)) appleAudiences.push(webLogin.apple_services_id);
// iPhoneへの通知（APNs）。鍵が無ければ送らない（自分で立てたサーバーは Web Push を後で足す）。
// 鍵は APNS_KEY_FILE（.p8 のファイル。読み取り専用で渡す）か APNS_KEY（PEMの中身。改行は \n）で渡す。
const apnsKey = env.APNS_KEY_FILE ? (existsSync(env.APNS_KEY_FILE) ? readFileSync(env.APNS_KEY_FILE, "utf8") : "") : (env.APNS_KEY ?? "").replace(/\\n/g, "\n");
if (env.APNS_KEY_FILE && !apnsKey) console.error(`approval-box-server: APNS_KEY_FILE（${env.APNS_KEY_FILE}）が読めません。iPhoneへの通知は送りません。`);
let apnsSend: Apns["send"] | undefined;
const apnsItem = moduleItem("AUTH_ITEM_APNS", "approvalbox-apns");
const apnsSigner: Signer | undefined = !(env.APNS_KEY_ID && env.APNS_TEAM_ID) ? undefined : apnsItem ? moduleSigner(authSocket, apnsItem) : apnsKey ? keySigner(createPrivateKey(apnsKey), "ES256") : undefined; // 環境の鍵が読めなければ、今まで通りここで止まる
if (apnsSigner && env.APNS_KEY_ID && env.APNS_TEAM_ID) {
  const apns = new Apns({ sign: apnsSigner, keyId: env.APNS_KEY_ID, teamId: env.APNS_TEAM_ID, topic: env.APNS_TOPIC ?? "dev.kitepon.approvalbox" });
  console.log(`approval-box-server: iPhoneへの通知を送ります（key ${env.APNS_KEY_ID}${apnsItem ? "、署名は認証モジュール" : ""}）`);
  apnsSend = apns.send;
}
// App Storeの購入の照合。商品IDが無ければ受け付けない。本番の購入にはアプリのApple ID（数字）が要る。
const appStoreProducts = (env.APPSTORE_PRODUCT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// 契約の状態をAppleのサーバーから読む鍵（App Store Connectの In-App Purchase のキー）。3つ揃わなければ従来どおり、署名付きの取引の値で決める。
const appStoreApi = { issuerId: (env.APPSTORE_ISSUER_ID ?? "").trim(), keyId: (env.APPSTORE_KEY_ID ?? "").trim(), privateKey: secretValue("APPSTORE_PRIVATE_KEY").replace(/\\n/g, "\n") };
const appStoreItem = moduleItem("AUTH_ITEM_APPSTORE", "approvalbox-appstore");
const appStoreSigner: Signer | undefined = appStoreItem ? moduleSigner(authSocket, appStoreItem) : appStoreApi.privateKey ? keySigner(appStoreApi.privateKey, "ES256") : undefined;
const appStoreApiOn = !!appStoreApi.issuerId && !!appStoreApi.keyId && !!appStoreSigner;
if (appStoreProducts.length) console.log(appStoreApiOn ? `approval-box-server: App Storeの契約の状態をAppleから読みます（key ${appStoreApi.keyId}）` : "approval-box-server: App Store Server APIの鍵（APPSTORE_ISSUER_ID・APPSTORE_KEY_ID・APPSTORE_PRIVATE_KEY）が揃っていません。App Storeの契約は署名付きの取引の値だけで決めます。");
const appStore = appStoreProducts.length ? new AppStore(db, accounts, {
  ...(appStoreApiOn ? { api: { issuerId: appStoreApi.issuerId, keyId: appStoreApi.keyId, sign: appStoreSigner! } } : {}),
  bundleId: env.APPSTORE_BUNDLE_ID || "dev.kitepon.approvalbox", // compose は未設定を空文字で渡す
  ...(env.APPSTORE_APP_APPLE_ID ? { appAppleId: Number(env.APPSTORE_APP_APPLE_ID) } : {}),
  productIds: appStoreProducts,
  rootCertificates: appleRootCertificates(env.APPLE_ROOT_CERTS ?? join(here, "..", "certs")),
}) : undefined;
// Google Playの購入の照合。商品・サービスアカウントの鍵・Pub/Subのpush設定が揃った時だけ使う。
const playProducts = (env.PLAY_PRODUCT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// 鍵は保管庫の項目の2つの欄（client_email・private_key）から別々に受ける。PEMの改行が \n の文字で届いても読めるようにする。
const playClientEmail = (env.PLAY_CLIENT_EMAIL ?? "").trim();
const playPrivateKey = secretValue("PLAY_PRIVATE_KEY").replace(/\\n/g, "\n");
const playItem = moduleItem("AUTH_ITEM_PLAY", "approvalbox-play");
const playSigner: Signer | undefined = playItem ? moduleSigner(authSocket, playItem) : playPrivateKey ? keySigner(playPrivateKey, "RS256") : undefined;
const playSigning = playClientEmail && playSigner ? { client_email: playClientEmail, sign: playSigner } : undefined;
const playPushAudience = (env.PLAY_PUSH_AUDIENCE ?? "").trim();
const playPushServiceAccount = (env.PLAY_PUSH_SERVICE_ACCOUNT ?? "").trim();
const play = billing === "store" && playProducts.length && playSigning && playPushAudience && playPushServiceAccount
  ? new Play(db, accounts, { packageName: env.PLAY_PACKAGE_NAME?.trim() || "dev.kitepon.approvalbox", productIds: playProducts, serviceAccount: playSigning, pushAudience: playPushAudience, pushServiceAccount: playPushServiceAccount })
  : undefined;
if (play) console.log("approval-box-server: Google Playでの契約を受け付けます");
// Androidへの通知（FCM）。Firebaseのプロジェクトと、Google Playと同じサービスアカウントの鍵が揃った時だけ送る。
const fcmProject = (env.FCM_PROJECT_ID ?? "").trim();
const fcm = fcmProject && playSigning ? new Fcm({ projectId: fcmProject, serviceAccount: playSigning }) : undefined;
if (fcm) console.log(`approval-box-server: Androidへの通知を送ります（project ${fcmProject}）`);
if (apnsSend || fcm) new Notifier(db, events, { ...(apnsSend ? { apns: apnsSend } : {}), ...(fcm ? { fcm: fcm.send } : {}) });
// 答えを call-bridge の通話で届ける接続（GrokBotなど）。認証モジュールの項目が無く、ヘッダーのファイル（Authorization など）も読めなければ使わない。
const callBridgeIds = (env.CALL_BRIDGE_CONNECTIONS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
let callBridgeConnections: Set<string> | undefined;
if (callBridgeIds.length) {
  // 認証モジュールの項目（AUTH_ITEM_CALLBRIDGE）があれば、Authorization はモジュールが付ける。無ければ今まで通りヘッダーのファイル。
  const bridgeItem = moduleItem("AUTH_ITEM_CALLBRIDGE", "approvalbox-callbridge");
  const file = env.CALL_BRIDGE_HEADERS_FILE ?? "";
  if (!bridgeItem && (!file || !existsSync(file))) {
    console.error(`approval-box-server: CALL_BRIDGE_HEADERS_FILE（${file || "未設定"}）が読めません。call-bridge での配送は使いません。`);
  } else {
    const send = callBridgeSender({
      url: env.CALL_BRIDGE_URL || "https://call.kitepon.dev/mcp",
      ...(bridgeItem ? { fetch: moduleFetch(authSocket, bridgeItem) } : { headers: readHeaderFile(file) }),
      localSystem: env.CALL_BRIDGE_LOCAL_SYSTEM || "local",
      localId: env.CALL_BRIDGE_LOCAL_ID || "approval-box",
      localLabel: env.CALL_BRIDGE_LOCAL_LABEL || "Approval Box",
      memberSystem: env.CALL_BRIDGE_MEMBER_SYSTEM || "grokbot",
    });
    callBridgeConnections = new Set(callBridgeIds);
    const deliverer = new CallBridgeDeliverer(db, decisions, events, send, callBridgeConnections);
    setInterval(() => { void deliverer.sync(); }, 60_000).unref();
    void deliverer.sync();
    console.log(`approval-box-server: call-bridge で答えを届けます（接続 ${callBridgeIds.length}）`);
  }
}
// login-billing keyholes (local-form.md): /v1/keys/*, and a signed request on /v1 and /pc/v1 is a device of entry E.
// The events reach peer-channel, which is made below with these keyholes (hence the late reference).
let peerChannel: PeerChannel | undefined;
const entries = createEntries({ db, accounts, attachments, peerChannel: () => peerChannel?.part });
let keyholes: (AppKeyholes & { store: { sweep(): void } }) | undefined;
try {
  keyholes = createAppKeyholes({ db, origin: publicUrl, entries });
} catch (error) {
  console.error(`approval-box-server: keyholes are off (${error instanceof Error ? error.message : "unknown"})`); // the library's message names the setting only (origin, appId)
}
// peer-channel の server part（/pc/v1）。PC_OFFER=off は /pc/v1 を置かず peer_channel を名乗らない。
if (keyholes && env.PC_OFFER?.trim() !== "off") {
  const turnSecret = secretValue("PC_TURN_SECRET");
  const turnUrls = (env.PC_TURN_URLS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const cfKeyId = env.PC_TURN_CF_KEY_ID?.trim();
  const cfToken = secretValue("PC_TURN_CF_API_TOKEN");
  // Cloudflare TURN が揃っていればそれ、無ければ coturn の共有の秘密、どちらも無ければ TURN なし。
  const turn = cfKeyId && cfToken ? cloudflareTurn(cfKeyId, cfToken) : turnSecret && turnUrls.length ? { secret: turnSecret, urls: turnUrls } : undefined;
  const waker = new Waker(db, { ...(apnsSend ? { apns: apnsSend } : {}), ...(fcm ? { fcm: fcm.send } : {}) });
  peerChannel = createPeerChannel({ accounts, publicUrl, mirrorPath: join(dataDir, "pc-mirror.db"), wake: waker.wake, ...(turn ? { turn } : {}), keyholes });
  console.log(`approval-box-server: peer-channel を /pc/v1 に置きます（TURN ${!turn ? "なし" : "generate" in turn ? "Cloudflare" : `coturn ${turnUrls.length}`}）`);
}
// アプリのリンク（/.well-known）。AB_ANDROID_APP_LINKS・AB_APPLE_APP_IDS が無ければ 404 で答える。
const appLinks = parseAppLinks(env.AB_ANDROID_APP_LINKS, env.AB_APPLE_APP_IDS);
for (const problem of appLinks.problems) console.error(`approval-box-server: アプリのリンクの設定の形が違うので外しました（${problem}）`);
const diagnosticsAdminToken = env.DIAGNOSTICS_ADMIN_KEY_FILE ? readFileSync(env.DIAGNOSTICS_ADMIN_KEY_FILE,"utf8").trim() : env.DIAGNOSTICS_ADMIN_KEY;
// 管理の鍵の SHA-256（16進）。鍵そのものをサーバーに置かずに照合する。
const diagnosticsAdminTokenSha256 = (env.DIAGNOSTICS_ADMIN_KEY_SHA256 ?? "").trim().toLowerCase() || undefined;
if (diagnosticsAdminTokenSha256 && !/^[0-9a-f]{64}$/.test(diagnosticsAdminTokenSha256)) console.error("approval-box-server: DIAGNOSTICS_ADMIN_KEY_SHA256 は16進64文字ではないので、管理の鍵の照合には使いません");
// 停止の合図。開いたままの更新の知らせ（SSE）を正しく閉じてから終える。
const shutdown = new AbortController();
const app = createApp({ shutdown: shutdown.signal, diagnosticsAdminToken, ...(diagnosticsAdminTokenSha256 ? { diagnosticsAdminTokenSha256 } : {}), db, accounts, decisions, events, publicUrl, attachments, appleAudiences, googleAudiences, webLogin, ...(appStore ? { appStore } : {}), ...(play ? { play } : {}), remoteMcp: { attachments, ...(callBridgeConnections ? { callBridgeConnections } : {}) }, ...(peerChannel ? { peerChannel: peerChannel.part } : {}), appLinks: appLinks.links, ...(keyholes ? { keyholes } : {}) }, { staticHandler });

setInterval(() => {
  new Diagnostics(db).prune();
  decisions.purgeExpired();
  decisions.pruneSecrets();
  attachments.gc();
  accounts.prunePairings();
  keyholes?.store.sweep();
  // Retention: entries unused for 90 days, content and keyholes together (contract §11.7). Checked hourly with the other sweeps; the 90-day line moves by at most an hour.
  const erased = entries.sweep();
  if (erased) console.log(`approval-box-server: erased ${erased} unused entries`);
  accounts.pruneRevokedConnections();
  events.prune(1);
}, 3600_000).unref();

const server = serve({ fetch: app.fetch, port, ...(peerChannel ? { createServer: peerChannel.createServer } : {}) }, () => {
  console.log(`approval-box-server: ${publicUrl} (port ${port}, data ${dataDir}, billing ${billing}${webRoot ? "" : ", web未ビルド"})`);
});

// コンテナの中ではこのプロセスが PID 1 で、合図を受ける処理が無いと SIGTERM は無視される。
// その場合 docker stop は10秒待ってから強制終了し、処理中の応答とSSEが途中で切れる。
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(`approval-box-server: ${signal} を受けて停止します`);
    shutdown.abort();
    peerChannel?.part.close(); // 合図の接続を閉じ、登録の写しの DB を閉じる
    const finish = () => { try { db.close(); } catch { /* 既に閉じている */ } process.exit(0); };
    server.close(finish);
    // 新しい要求は受けず、処理中の応答が終わるのを待つ。待ちすぎないよう上限を置く。
    const http = server as { closeIdleConnections?: () => void; closeAllConnections?: () => void };
    http.closeIdleConnections?.();
    setTimeout(() => http.closeAllConnections?.(), 3000).unref();
    setTimeout(finish, 6000).unref();
  });
}
