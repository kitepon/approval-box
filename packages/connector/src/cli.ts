#!/usr/bin/env node
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import QRCode from "qrcode";
import { Api, ServerError } from "./api.ts";
import { OFFICIAL_SERVER, hostedFile, readConfig, renameWithRetry, requireConfig, writeConfig, writeJsonFile } from "./config.ts";
import { renameSync } from "node:fs";
import { admissionFile, modeFile, pcPrepared, serverOffersPeerChannel, v1Connection } from "./pc-mode.ts";
import { daemonStatus, ensureDaemon, runDaemon } from "./daemon.ts";
import { exportConnection } from "./connection-export.ts";
import { CLIENT, HARNESSES, LABEL, type Target, detect, filesOf, harnessEntries, instructionsFileOf, register, registered, unregister } from "./harness.ts";
import { INSTRUCTION_TEXT, managedElsewhere } from "./instructions.ts";
import { runMcp } from "./mcp.ts";
import { home } from "./profile.ts";
import { tr } from "./i18n.ts";
import { runtimeDir } from "./runtime.ts";
import { VERSION, osName } from "./version.ts";

const argv = process.argv.slice(2);
const command = argv[0] ?? "help";
const flag = (name: string) => argv.includes(`--${name}`);
const option = (name: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
};
const out = (line = "") => process.stdout.write(`${line}\n`);

type Check = { connection_id: string; client: string; status: string; failed_step?: string; detail?: string; tested_at?: string };
const STATUS_LABEL: Record<string, string> = {
  untested: tr("未テスト", "not tested"), waiting_answer: tr("答え待ち（アプリかWeb版で答えてください）", "waiting for your answer (in the app or on the web)"),
  waiting_ai: tr("AIへ配送中", "delivering to the AI"), passed: tr("✓ 確認済み", "✓ verified"), failed: tr("✗ 失敗", "✗ failed"),
};
const FAILED_HINT: Record<string, string> = {
  request: tr("AIにApproval Boxが登録されていません。npx approval-box setup をやり直し、AIを再起動してください。", "Approval Box is not registered in the AI. Run npx approval-box setup again and restart the AI."),
  notify: tr("アプリの通知が届いていません。アプリの通知の許可を確かめてください。", "The app notification did not arrive. Check the app's notification permission."),
  delivery: tr("答えがAIへ届きませんでした。npx approval-box doctor で原因を確かめてください。", "The answer did not reach the AI. Run npx approval-box doctor to find the cause."),
};

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // 閉じた標準入力では question が終わらないので、close と待ち合わせる。
  const closed = new Promise<null>((resolve) => rl.once("close", () => resolve(null)));
  try {
    const answer = await Promise.race([rl.question(question), closed]);
    if (answer === null) throw new Error(tr("入力が閉じられたので中止しました。確認を省くには --yes を付けてください。", "Input closed, so nothing was changed. Use --yes to skip the confirmation."));
    return answer.trim();
  } finally { rl.close(); }
}

/** 実行に要るファイルを ~/.approval-box/runtime/<版> へ複製する。hookには絶対pathが書かれるため、npxのキャッシュを指させない。 */
function installRuntime(): string {
  const target = join(home(), "runtime", VERSION);
  if (runtimeDir() !== target) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    cpSync(runtimeDir(), target, { recursive: true });
    // node-datachannel と各OSのビルド済みの部品（peer-channel の道でだけ読む）。npm は node_modules の名前の置き場を配らないので、ここで名前を戻す。
    if (existsSync(join(target, "native"))) renameSync(join(target, "native"), join(target, "node_modules"));
  }
  const bin = join(home(), "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const launcher = join(bin, "approval-box");
  const temp = `${launcher}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(join(target, "cli.mjs")).href)};\n`, { mode: 0o755 });
    chmodSync(temp, 0o755);
    renameWithRetry(temp, launcher);
  } finally { rmSync(temp, { force: true }); }
  return launcher;
}

function selectedTargets(): Target[] {
  const only = option("only");
  if (only) {
    const names = only.split(",").map((s) => s.trim()) as Target[];
    for (const name of names) if (!HARNESSES.includes(name)) throw new Error(tr(`--only に指定できるのは ${HARNESSES.join(",")} です`, `--only accepts ${HARNESSES.join(",")}`));
    return names;
  }
  return HARNESSES.filter(detect);
}

/**
 * peer-channel の鍵の結び付け（契約 5.4、c8c）。サーバーが peer_channel を出している時だけ、ペアリングの前に鍵と秘密を作り、
 * QRを PC1PAIR の形（アプリの読み取り口だけが読む。URLでない）にし、入力用の16文字を出す。答えの後に、アプリと pc1-join → pc1-admit を交わす。
 */
async function peerChannelBinding(server: string) {
  let offered: boolean;
  try { offered = await serverOffersPeerChannel(server); }
  catch (error) { out(tr(`（peer-channel を使えるかサーバーに確かめられませんでした: ${(error as Error).message}。今の道でつなぎます）`, `(Could not ask the server about peer-channel: ${(error as Error).message}. Connecting the current way.)`)); return null; }
  if (!offered) return null;
  const [{ loadOrCreateKeys }, { startPairingBinding }] = await Promise.all([import("./pc-keys.ts"), import("@kitepon/peer-channel/pairing")]);
  return startPairingBinding(await loadOrCreateKeys());
}

async function pair(server: string, targets: Target[]): Promise<{ token: string; connection_id: string }> {
  const api = new Api({ server });
  const deviceName = option("name") ?? hostname();
  const binding = await peerChannelBinding(server);
  const started = await api.call<{ pairing_id: string; code: string; qr_url: string; poll_secret: string; expires_at: string }>("POST", "/pairing", {
    device_name: deviceName, os: osName(), clients: targets.map((t) => CLIENT[t]),
  });
  out(tr("\nこの端末をApproval Boxのアカウントに結びます。", "\nLinking this computer to your Approval Box account."));
  out(tr("親端末のアプリの「接続」→「AIをつなぐ」で、次のQRコードを読むか、コードを入力してください。\n", "In the app on your parent device, open Connections → Connect an AI, then scan this QR code or enter the code.\n"));
  out(await QRCode.toString(binding ? binding.qrText(started.code) : started.qr_url, { type: "terminal", small: true }));
  out(tr(`  コード: ${started.code}`, `  Code: ${started.code}`));
  if (binding) out(tr(`  確かめの文字（コードと一緒にアプリへ入力）: ${binding.typedCode}`, `  Check characters (enter in the app with the code): ${binding.typedCode}`));
  else out(`  URL:    ${started.qr_url}`);
  out(tr(`  （期限: ${new Date(started.expires_at).toLocaleString()}）\n`, `  (Expires: ${new Date(started.expires_at).toLocaleString()})\n`));
  for (;;) {
    const result = await api.call<{ status: string; token?: string; connection_id?: string }>("GET", `/pairing/${started.pairing_id}`, undefined, { "x-poll-secret": started.poll_secret });
    if (result.status === "claimed" && result.token) {
      if (binding) await finishBinding(server, result.token, binding);
      return { token: result.token, connection_id: result.connection_id! };
    }
    if (result.status === "rejected") throw new Error(tr("アプリで「心当たりがない」が押されました。もう一度 npx approval-box setup を実行してください。", "The request was rejected in the app. Run npx approval-box setup again."));
    if (result.status === "expired" || result.status === "delivered") throw new Error(tr("ペアリングの期限が切れました。もう一度 npx approval-box setup を実行してください。", "Pairing expired. Run npx approval-box setup again."));
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

/** ペアリングの答えの後、アプリと鍵を結ぶ。結べなければ名前付きで伝え、今の道のまま使える（peer-channel の道は、結べた時だけ）。 */
async function finishBinding(server: string, token: string, binding: NonNullable<Awaited<ReturnType<typeof peerChannelBinding>>>) {
  out(tr("アプリと、この端末の鍵を結んでいます（最大5分）…", "Linking the app and the key of this computer (up to 5 minutes)…"));
  try {
    const info = await new Api({ server, token }).call<{ connection_id: string; me: { user_id: string } }>("GET", "/connection");
    const admission = await binding.complete({ server: { url: server, headers: { authorization: `Bearer ${token}` } }, connectionId: info.connection_id });
    writeJsonFile(admissionFile(), admission);
    out(tr("鍵を結びました。申請と答えは、サーバーを通らずにこの端末とアプリの間で運ばれます。", "Key linked. Requests and answers now travel between this computer and the app without passing through the server."));
  } catch (error) {
    const code = (error as { code?: string }).code ?? "binding_failed";
    out(tr(`鍵を結べませんでした（${code}: ${(error as Error).message}）。この端末は今までの道で使えます。`, `Could not link the key (${code}: ${(error as Error).message}). This computer still works the previous way.`));
  }
}

/**
 * pair --json（c8h）: 画面を見ない監督役のためのペアリング。状態ごとに1行のJSON（approval-box.pair.v1）を出し、bound の時だけ 0 で終わる。
 * 設定は claimed で保存（接続はそこから在る）、登録は bound で保存。結べなければ同じ接続を --rebind で結び直す。
 */
async function pairJson() {
  const emit = (state: string, fields: Record<string, unknown> = {}) => { out(JSON.stringify({ schema: "approval-box.pair.v1", state, ...fields })); };
  const fail = (code: string, message: string) => { emit("failed", { code, message }); process.exitCode = 1; };
  if (argv[1] === "status") {
    const config = readConfig();
    const path = !config?.token ? undefined : v1Connection() ? "v1" : pcPrepared() ? "peer_channel" : undefined;
    out(JSON.stringify({ schema: "approval-box.pair-status.v1", paired: path !== undefined, ...(config?.connection_id ? { connection_id: config.connection_id } : {}), ...(config?.server ? { server: config.server } : {}), ...(path ? { path } : {}) }));
    return;
  }
  if (flag("rebind")) {
    const config = readConfig();
    if (!config?.token) return fail("not_paired", tr("保存した接続がありません。approval-box pair --json でつないでください。", "No saved connection. Connect with approval-box pair --json."));
    if (config.path === "v1") return fail("v1_connection", tr("この接続は /v1 の道です。鍵は使わないので、結び直しは要りません。", "This connection uses /v1. It has no key, so there is nothing to link again."));
    const { rebindKeys } = await import("./pc-rebind.ts");
    try {
      await rebindKeys({ server: config.server, token: config.token }, {
        show: (qrText, typedCode) => emit("waiting", { typed_secret: typedCode, qr_text: qrText, expires_at: new Date(Date.now() + 5 * 60_000).toISOString() }),
        restart: async () => { const st = daemonStatus(); if (st.running && st.pid) { try { process.kill(st.pid, "SIGTERM"); } catch { /* 既に終わっている */ } } }, // 監督役が起こし直す
      });
      emit("bound", { ...(config.connection_id ? { connection_id: config.connection_id } : {}) });
    } catch (error) { fail((error as { code?: string }).code ?? "binding_failed", (error as Error).message); }
    return;
  }
  const server = (option("server") ?? readConfig()?.server ?? process.env.APPROVAL_BOX_SERVER ?? OFFICIAL_SERVER).replace(/\/$/, "");
  // --v1: 鍵を結ばず、サーバーの /connector/v1 の道でつなぐ（peer_channel を出していないサーバーで、アプリのQR読み取りに使う）。
  const binding = flag("v1") ? null : await peerChannelBinding(server).catch(() => null);
  if (!binding && !flag("v1")) return fail("server_flag_off", tr("このサーバーは peer-channel を出していないか、確かめられません。", "This server does not offer peer-channel, or it could not be checked."));
  const api = new Api({ server });
  const deviceName = option("name") ?? hostname();
  const started = await api.call<{ pairing_id: string; code: string; qr_url: string; poll_secret: string; expires_at: string }>("POST", "/pairing", { device_name: deviceName, os: osName(), clients: [] });
  emit("waiting", { pairing_id: started.pairing_id, code: started.code, ...(binding ? { typed_secret: binding.typedCode } : {}), qr_text: binding ? binding.qrText(started.code) : started.qr_url, expires_at: started.expires_at });
  for (;;) {
    const result = await api.call<{ status: string; token?: string; connection_id?: string }>("GET", `/pairing/${started.pairing_id}`, undefined, { "x-poll-secret": started.poll_secret });
    if (result.status === "claimed" && result.token) {
      writeConfig({ server, token: result.token, ...(result.connection_id ? { connection_id: result.connection_id } : {}), device_name: deviceName, ...(binding ? {} : { path: "v1" as const }) });
      emit("claimed", { ...(result.connection_id ? { connection_id: result.connection_id } : {}), ...(binding ? {} : { path: "v1" }) });
      if (!binding) return; // /v1 の道には結ぶ鍵が無い。claimed で終わり（exit 0）
      try {
        const info = await new Api({ server, token: result.token }).call<{ connection_id: string; me: { user_id: string } }>("GET", "/connection");
        writeJsonFile(admissionFile(), await binding.complete({ server: { url: server, headers: { authorization: `Bearer ${result.token}` } }, connectionId: info.connection_id }));
        return emit("bound", { connection_id: info.connection_id });
      } catch (error) { return fail((error as { code?: string }).code ?? "binding_failed", tr(`${(error as Error).message}（approval-box pair --json --rebind で同じ接続を結び直せます）`, `${(error as Error).message} (run approval-box pair --json --rebind to link the same connection again)`)); }
    }
    if (result.status === "rejected") return fail("rejected", tr("アプリで「心当たりがない」が押されました。", "The request was rejected in the app."));
    if (result.status === "expired" || result.status === "delivered") return fail("expired", tr("ペアリングの期限が切れました。", "Pairing expired."));
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function waitForChecks(api: Api, clients: string[]) {
  out(tr("\n■ セットアップ確認", "\n■ Setup check"));
  out(tr("答えがAIまで届くことを確かめます。使うAIを開いて、こう言ってください:", "Checking that answers reach your AI. Open your AI and say:"));
  out(tr("\n    Approval Boxのsetup_testを実行して\n", "\n    Run Approval Box setup_test\n"));
  out(tr("AIがテストの申請を出します。アプリかWeb版で答えると、答えがAIへ届き、確認が終わります。", "The AI files a test request. Answer it in the app or on the web; the check finishes when the answer reaches the AI."));
  out(tr("（AIを開いたままのものは、新しい会話で試すか、AIを再起動してください。終わるまで待ちます。Ctrl+C でやめても、あとで npx approval-box test で続けられます）\n", "(If an AI was already open, start a new conversation or restart it. Waiting until done; if you press Ctrl+C, continue later with npx approval-box test.)\n"));
  const shown = new Map<string, string>();
  for (;;) {
    const info = await api.call<{ connection_id: string; me: { setup: { checks: Check[] } } }>("GET", "/connection");
    const mine = info.me.setup.checks.filter((c) => c.connection_id === info.connection_id && clients.includes(c.client));
    for (const check of mine) {
      const line = `  ${check.client}: ${STATUS_LABEL[check.status] ?? check.status}${check.status === "failed" && check.failed_step ? ` — ${FAILED_HINT[check.failed_step] ?? ""}${check.detail ? tr(`（${check.detail}）`, ` (${check.detail})`) : ""}` : ""}`;
      if (shown.get(check.client) !== line) { out(line); shown.set(check.client, line); }
    }
    if (mine.length && mine.every((c) => c.status === "passed")) {
      out(tr("\nすべてのAIで確認が済みました。Approval Boxを使えます。", "\nAll AIs are verified. Approval Box is ready."));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

/** setup --rebind: ペアリング済みの接続に新しい鍵を結ぶ（peer-channel 契約 0.5.3）。製品のペアリングはやり直さない。 */
async function rebind() {
  const config = requireConfig();
  const { rebindKeys } = await import("./pc-rebind.ts");
  try {
    await rebindKeys(config, {
      show: async (text, typed) => {
        out(tr("この端末の鍵を結び直します。アプリの「接続」で、次のQRコードを読むか、確かめの文字を入力してください（最大5分）。\n", "Linking a new key for this computer. In the app, open Connections, then scan this QR code or enter the check characters (up to 5 minutes).\n"));
        out(await QRCode.toString(text, { type: "terminal", small: true }));
        out(tr(`  確かめの文字: ${typed}\n`, `  Check characters: ${typed}\n`));
      },
      restart: async () => {
        // 新しい鍵で動かすため、配送デーモンを起こし直す。
        await stopDaemon();
        ensureDaemon();
      },
    });
    out(tr("鍵を結び直しました。申請と答えは、新しい鍵で運ばれます。", "Key linked again. Requests and answers now use the new key."));
  } catch (error) {
    const code = (error as { code?: string }).code ?? "binding_failed";
    out(tr(`鍵を結び直せませんでした（${code}: ${(error as Error).message}）。前の鍵のままです。`, `Could not link a new key (${code}: ${(error as Error).message}). The previous key is kept.`));
    process.exitCode = 1;
  }
}

async function setup() {
  if (flag("rebind")) return rebind();
  const config = readConfig();
  const server = (option("server") ?? config?.server ?? process.env.APPROVAL_BOX_SERVER ?? OFFICIAL_SERVER).replace(/\/$/, "");
  const targets = selectedTargets();
  if (!targets.length) throw new Error(tr("Claude Code・Codex・Cursor・Grok のどれも見つかりません。先にAIを入れるか、--only で指定してください。", "None of Claude Code, Codex, Cursor or Grok was found. Install one first, or name it with --only."));

  out(tr(`Approval Box ${VERSION} のセットアップ`, `Approval Box ${VERSION} setup`));
  out(tr(`サーバー: ${server}\n`, `Server: ${server}\n`));
  // 席のCLI設定を一人で書く管理元（BellTeam）は、harness-entries --json を読んで自分で登録する。
  const noRegister = flag("no-register");
  if (noRegister) out(tr(`AIの設定ファイルは書き換えません（登録は harness-entries --json を読む管理元が行います）。対象: ${targets.map((t) => LABEL[t]).join(", ")}\n`, `AI settings files are not changed (the host that reads harness-entries --json registers them). Targets: ${targets.map((t) => LABEL[t]).join(", ")}\n`));
  else {
    out(tr("次のAIにApproval Boxを登録します。書き換えるファイル:", "Approval Box will be registered in these AIs. Files to be changed:"));
    for (const target of targets) out(`  ${LABEL[target]}: ${filesOf(target).join(", ")}`);
    out("");
  }
  if (targets.includes("claude")) out(tr("・Claude Code の Stop hook と SessionStart hook は、すべての会話で、ターンが終わるたび・会話が始まるたびに node を1回起動します（Approval Boxの申請が無ければすぐ終わります）。", "- The Claude Code Stop and SessionStart hooks start node once at every turn end and conversation start, in every conversation (they exit at once if there is no Approval Box request)."));
  if (targets.includes("codex")) out(tr("・Codex の答えは Aiterm の Steer で元の会話へ返します。旧版のApproval Box専用配送hookは撤去します。", "- Codex answers return to the conversation through Aiterm Steer. The old Approval Box delivery hooks are removed."));
  if (targets.includes("cursor") || targets.includes("grok")) out(tr("・Cursor（止まっている時）と Grok は、申請の時にAIが背景で受信を起動します。", "- With Cursor (when idle) and Grok, the AI starts a background receiver when it files a request."));
  out(tr(`・書き換える前のファイルは「${".approval-box-backup"}」を付けて控えます。元に戻すには npx approval-box uninstall。\n`, `- Each file is backed up with the .approval-box-backup suffix before changes. To undo: npx approval-box uninstall.\n`));
  if (!flag("yes") && !/^y(es)?$/i.test(await ask(tr("続けますか？ [y/N] ", "Continue? [y/N] ")))) { out(tr("やめました。", "Cancelled.")); return; }

  if (!noRegister) out(tr("\nAIが毎回読む全体の指示に、次の一節を足すと、AIがApproval Boxを使うようになります（外す時は uninstall）。", "\nAdding this paragraph (written in Japanese) to the global instructions your AI always reads makes it use Approval Box (uninstall removes it)."));
  if (!noRegister) out(tr(`  「${INSTRUCTION_TEXT}」`, `  “${INSTRUCTION_TEXT}”`));
  for (const target of noRegister ? [] : targets) {
    const file = instructionsFileOf(target);
    const link = file ? managedElsewhere(file) : null;
    out(`  ${LABEL[target]}: ${!file ? tr("会話の始まりのhook（hooks.json の sessionStart）で渡します", "passed by the conversation-start hook (sessionStart in hooks.json)") : link ? tr(`${file} は ${link} への参照で、別の所で管理されているので書きません（管理元の規範に一節を足してください）`, `${file} links to ${link}, which is managed elsewhere, so it is not written (add the paragraph to the source)`) : file}`);
  }
  const instructions = !noRegister && !flag("no-instructions") && (flag("yes") || !/^n(o)?$/i.test(await ask(tr("足しますか？ [Y/n] ", "Add it? [Y/n] "))));

  const cli = installRuntime();
  const given = option("token");
  const saved = config?.server === server ? config : null;
  const check = async (token: string) => {
    try {
      await new Api({ server, token }).call("GET", "/connection");
    } catch (error) {
      if (error instanceof ServerError && error.code === "network" && !option("server") && server !== OFFICIAL_SERVER) {
        throw new Error(tr(`${error.message}\n前に保存した接続先（${server}）を使いました。公式サーバーを使うなら: npx approval-box setup --server ${OFFICIAL_SERVER}`, `${error.message}\nThe previously saved server (${server}) was used. To use the official server: npx approval-box setup --server ${OFFICIAL_SERVER}`));
      }
      throw error;
    }
  };
  // Check before overwriting config.json. Only a rejected saved token (never --token) falls back to a fresh pairing.
  let connection: { token: string; connection_id?: string; path?: "v1" } | undefined;
  const existing = given ?? saved?.token;
  if (existing) {
    try {
      await check(existing);
      connection = existing === saved?.token ? { token: existing, ...(saved.connection_id ? { connection_id: saved.connection_id } : {}), ...(saved.path ? { path: saved.path } : {}) } : { token: existing };
    } catch (error) {
      if (given || !(error instanceof ServerError && error.status === 401)) throw error;
      out(tr("保存した接続は使えなくなっています。もう一度つなぎます。", "The saved connection is no longer valid. Connecting again."));
      // The revoked connection's daemon and peer-channel records must not carry into the new one.
      await stopDaemon();
      rmSync(admissionFile(), { force: true });
      rmSync(modeFile(), { force: true });
    }
  }
  if (!connection) {
    connection = await pair(server, targets);
    await check(connection.token);
  }
  writeConfig({ server, ...connection, device_name: option("name") ?? hostname() });
  // A running daemon reads config.json once, at its start.
  if (config?.token !== connection.token || config?.server !== server) await stopDaemon();
  const api = new Api({ server, token: connection.token });

  // ここからは複製した置き場のコードで登録する（hookに書かれるpathを固定するため）。
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, [cli, "register", "--targets", noRegister ? "" : targets.join(","), ...(instructions ? ["--instructions"] : [])], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(tr("AIへの登録に失敗しました。", "Registering with the AI failed."));
  await api.call("PUT", "/connection/clients", { clients: targets.map((t) => CLIENT[t]), os: osName() });
  if (flag("no-test")) return;
  await waitForChecks(api, targets.map((t) => CLIENT[t]));
}

async function stopDaemon() {
  const status = daemonStatus();
  if (status.running && status.pid) { try { process.kill(status.pid); } catch { /* 既に終わっている */ } }
  for (let i = 0; i < 50 && daemonStatus().running; i++) await new Promise((r) => setTimeout(r, 200));
}

async function registerTargets() {
  const targets = (option("targets") ?? "").split(",").filter(Boolean) as Target[];
  let failed = false;
  for (const target of targets) {
    const result = await register(target, { instructions: flag("instructions") });
    out(`  ${LABEL[target]}: ${result.status === "registered" ? tr("登録しました", "registered") : `${tr("失敗", "failed")} — ${result.detail}`}`);
    if (result.note) out(`    ・${result.note}`);
    if (result.status === "failed") failed = true;
  }
  ensureDaemon();
  if (targets.length) out(tr("\n登録したAIは、開いている会話を閉じて開き直すとApproval Boxを使えます。", "\nClose and reopen conversations in the registered AIs to use Approval Box."));
  if (failed) process.exit(1);
}

async function uninstall() {
  if (!flag("yes") && !/^y(es)?$/i.test(await ask(tr("Approval Boxの登録を全部外し、この端末の接続を解除します。よろしいですか？ [y/N] ", "Remove all Approval Box registrations and disconnect this computer? [y/N] ")))) return;
  for (const target of HARNESSES) {
    if (!detect(target)) continue;
    const result = await unregister(target);
    out(`  ${LABEL[target]}: ${result.status === "removed" ? tr("外しました", "removed") : `${tr("失敗", "failed")} — ${result.detail}`}`);
  }
  const status = daemonStatus();
  if (status.running && status.pid) { try { process.kill(status.pid); } catch { /* 終わっている */ } }
  const config = readConfig();
  if (config?.token) {
    try { await new Api(config).call("DELETE", "/connection"); out(tr("  サーバー: この端末の接続を解除しました", "  Server: this computer was disconnected")); }
    catch (error) { out(tr(`  サーバー: 接続の解除に失敗しました（アプリの「接続」から外してください）: ${(error as Error).message}`, `  Server: disconnecting failed (remove it under Connections in the app): ${(error as Error).message}`)); }
  }
  rmSync(join(home(), "config.json"), { force: true });
  rmSync(join(home(), "bin", "approval-box"), { force: true });
  out(tr("\nApproval Boxを外しました。npm install -g で入れた場合は、npm uninstall -g approval-box で本体も消せます。", "\nApproval Box was removed. If installed with npm install -g, also run npm uninstall -g approval-box."));
}

async function status() {
  const config = readConfig();
  out(tr(`Approval Box ${VERSION}（${runtimeDir()}）`, `Approval Box ${VERSION} (${runtimeDir()})`));
  if (!config?.token) { out(tr("未接続です。npx approval-box setup を実行してください。", "Not connected. Run npx approval-box setup.")); return; }
  out(tr(`サーバー: ${config.server}`, `Server: ${config.server}`));
  try {
    const info = await new Api(config).call<{ connection_id: string; label: string; clients: string[]; me: { setup: { verified: boolean; checks: Check[] }; plan: string } }>("GET", "/connection");
    out(tr(`端末: ${info.label}  契約: ${info.me.plan}  セットアップ確認: ${info.me.setup.verified ? "済み" : "まだ"}`, `Device: ${info.label}  Plan: ${info.me.plan}  Setup check: ${info.me.setup.verified ? "done" : "not yet"}`));
    for (const check of info.me.setup.checks.filter((c) => c.connection_id === info.connection_id)) out(`  ${check.client}: ${STATUS_LABEL[check.status] ?? check.status}${check.tested_at ? tr(`（${check.tested_at}）`, ` (${check.tested_at})`) : ""}`);
  } catch (error) { out(tr(`サーバー: ${(error as Error).message}`, `Server: ${(error as Error).message}`)); }
  for (const target of HARNESSES) {
    if (!detect(target)) continue;
    const r = registered(target);
    out(`  ${LABEL[target]}: MCP ${r.mcp ? tr("登録済み", "registered") : tr("未登録", "not registered")}${r.hooks === null ? "" : ` / hook ${r.hooks ? tr("登録済み", "registered") : tr("未登録", "not registered")}`}${r.instructions === null ? "" : ` / ${tr("指示", "instructions")} ${r.instructions ? tr("あり", "present") : tr("なし", "missing")}`}`);
  }
  const d = daemonStatus();
  out(`${tr("配送デーモン", "Delivery daemon")}: ${d.running ? tr(`動作中（pid ${d.pid}）`, `running (pid ${d.pid})`) : tr("停止中（次の申請で起動します）", "stopped (starts with the next request)")}`);
}

async function doctor() {
  const problems: string[] = [];
  const hints: string[] = [];
  const config = readConfig();
  if (!config?.token) problems.push(tr("Approval Boxにつながっていません → npx approval-box setup", "Not connected to Approval Box → npx approval-box setup"));
  else {
    try { await new Api(config).call("GET", "/connection"); }
    catch (error) {
      problems.push(error instanceof ServerError && error.status === 401 ? tr("この端末の接続が外されています → npx approval-box setup", "The connection of this computer was removed → npx approval-box setup") : tr(`サーバーにつながりません: ${(error as Error).message}`, `Cannot reach the server: ${(error as Error).message}`));
    }
  }
  if (!existsSync(process.execPath)) problems.push(tr(`node が見つかりません（${process.execPath}）`, `node was not found (${process.execPath})`));
  for (const target of HARNESSES) {
    if (!detect(target)) continue;
    const r = registered(target);
    if (!r.mcp) problems.push(tr(`${LABEL[target]}: MCPが登録されていません → npx approval-box setup --only ${target}`, `${LABEL[target]}: MCP is not registered → npx approval-box setup --only ${target}`));
    if (r.hooks === false) problems.push(tr(`${LABEL[target]}: hookが登録されていません → npx approval-box setup --only ${target}`, `${LABEL[target]}: hooks are not registered → npx approval-box setup --only ${target}`));
    if (r.entry && !existsSync(r.entry)) problems.push(tr(`${LABEL[target]}: 登録先のファイルがありません（${r.entry}）。node やApproval Boxを入れ直した時に起きます → npx approval-box setup`, `${LABEL[target]}: the registered file is missing (${r.entry}). This happens after reinstalling node or Approval Box → npx approval-box setup`));
    // 足さないと選んだ人もいるので、問題ではなく案内にする
    if (r.mcp && r.instructions === false) {
      const file = instructionsFileOf(target);
      const link = file ? managedElsewhere(file) : null;
      hints.push(link
        ? tr(`${LABEL[target]}: 全体の指示（${file} → ${link}）にApproval Boxの一節がありません。別の所で管理されているので、管理元の規範に「${INSTRUCTION_TEXT}」を足してください`, `${LABEL[target]}: the global instructions (${file} → ${link}) lack the Approval Box paragraph. They are managed elsewhere, so add “${INSTRUCTION_TEXT}” to the source`)
        : tr(`${LABEL[target]}: 全体の指示にApproval Boxの一節がありません。AIが申請を出さない時は → npx approval-box setup --only ${target}`, `${LABEL[target]}: the global instructions lack the Approval Box paragraph. If the AI files no requests → npx approval-box setup --only ${target}`));
    }
  }
  for (const hint of hints) out(`・${hint}`);
  if (!problems.length) out(tr("問題は見つかりませんでした。届かない時は、AIに「Approval Boxのsetup_testを実行して」と言って、どこで止まるかを確かめてください。", "No problems found. If something does not arrive, tell your AI “Run Approval Box setup_test” to see where it stops."));
  else for (const problem of problems) out(`✗ ${problem}`);
  if (problems.length) process.exitCode = 1;
}

async function test() {
  const config = requireConfig();
  const api = new Api(config);
  const info = await api.call<{ clients: string[] }>("GET", "/connection");
  ensureDaemon();
  await waitForChecks(api, info.clients);
}

function help() {
  out(tr(`Approval Box ${VERSION}

  npx approval-box setup [--server URL] [--token TOKEN] [--only claude,codex,cursor,grok] [--no-instructions] [--no-register] [--no-test] [--name NAME] [--yes]
      AIにApproval Boxを登録し、この端末をアカウントに結び、セットアップ確認まで行う
      --no-register: AIの設定は書かない（CLI設定を一人で書く管理元が harness-entries を読んで登録する）
  npx approval-box setup --rebind  ペアリング済みのこの端末に、新しい鍵を結び直す（peer-channel の道。製品のペアリングはやり直さない）
  npx approval-box install-runtime  固定の実行入口を入れる（接続・AI登録は変更しない）
  approval-box harness-entries --json  登録内容（MCP・hook・許可）をJSONで管理元へ渡す。固定の実行入口から呼ぶ
  npx approval-box test       接続テスト（AIに「Approval Boxのsetup_testを実行して」と言って確かめる）
  npx approval-box status     つながり、登録、確認の状態
  npx approval-box doctor     届かない時の原因を調べる
  approval-box pair --json --v1  鍵を結ばず /v1 の道でつなぐ（waiting の qr_text をアプリの「QRコードを読む」で読む。claimed で終わる）
  npx approval-box connection export --json  接続情報（秘密）をJSONで他のプログラムへ渡す
  npx approval-box uninstall [--yes]  登録を全部外し、この端末の接続を解除する
  approval-box --help | --version  使い方・版を表示する`, `Approval Box ${VERSION}

  npx approval-box setup [--server URL] [--token TOKEN] [--only claude,codex,cursor,grok] [--no-instructions] [--no-register] [--no-test] [--name NAME] [--yes]
      Register Approval Box with your AIs, link this computer to your account, and run the setup check
      --no-register: do not write AI settings (the host that owns them registers from harness-entries)
  npx approval-box setup --rebind  Link a new key to this already paired computer (peer-channel; product pairing is not redone)
  npx approval-box install-runtime  Install the stable executable (no change to the connection or AI registrations)
  approval-box harness-entries --json  Print the registration (MCP, hooks, permissions) as JSON for a host; call it from the stable executable
  npx approval-box test       Connection test (tell your AI "Run Approval Box setup_test")
  npx approval-box status     Connection, registrations and check state
  npx approval-box doctor     Find why answers do not arrive
  approval-box pair --json --v1  Connect over /v1 without keys (read the waiting qr_text with "Scan QR code" in the app; ends at claimed)
  npx approval-box connection export --json  Hand the connection (secret) to another program as JSON
  npx approval-box uninstall [--yes]  Remove all registrations and disconnect this computer
  approval-box --help | --version  Show this help or the version`));
}

/** Cursorの sessionStart hook。全体の指示の一節を会話へ渡す。 */
async function cursorContext() {
  for await (const _ of process.stdin) { /* 入力は使わない */ }
  out(JSON.stringify({ additional_context: `## Approval Box\n\n${INSTRUCTION_TEXT}` }));
}

const commands: Record<string, () => Promise<void> | void> = {
  setup, test, status, doctor, uninstall, help,
  "install-runtime": () => { out(installRuntime()); },
  "harness-entries": () => {
    if (argv.length !== 2 || argv[1] !== "--json") throw new Error("Usage: approval-box harness-entries --json");
    // npxのキャッシュや作業tree上のpathは消えるので、登録させない。
    if (runtimeDir() !== join(home(), "runtime", VERSION)) throw new Error("APPROVAL_BOX_RUNTIME_NOT_INSTALLED: run approval-box install-runtime, then invoke its stable executable");
    out(JSON.stringify(harnessEntries()));
  },
  connection: () => {
    if (argv.length !== 3 || argv[1] !== "export" || argv[2] !== "--json") throw new Error("Usage: approval-box connection export --json");
    out(JSON.stringify(exportConnection()));
  },
  register: registerTargets,
  "cursor-context": cursorContext,
  mcp: runMcp,
  // BellTeamの席（a514n）: 本体のデーモン（daemon --hosted）のソケットを使う。ペアリングは本体だけ。--off で今の道へ戻す。
  "use-hosted": () => {
    const socket = option("socket");
    if (!(argv.length === 3 && socket && !socket.startsWith("--")) && !(argv.length === 2 && flag("off"))) throw new Error("Usage: approval-box use-hosted --socket <path> | use-hosted --off");
    if (socket) writeJsonFile(hostedFile(), { socket });
    else rmSync(hostedFile(), { force: true });
    // 動いている席のデーモンを止める。次の道具の呼び出しで、新しい道のデーモンが起きる。
    const running = daemonStatus();
    if (running.running && running.pid) { try { process.kill(running.pid, "SIGTERM"); } catch { /* 既に終わっている */ } }
    out(JSON.stringify({ schema: "approval-box.use-hosted.v1", socket: socket ?? null }));
  },
  daemon: () => runDaemon({ hosted: flag("hosted") }),
  pair: () => { if (!flag("json")) throw new Error("Usage: approval-box pair --json [--server URL] [--name NAME] [--v1] | pair --json --rebind | pair status --json"); return pairJson(); },
  version: () => {
    if (argv.length === 2 && argv[1] === "--json") {
      out(JSON.stringify({ schema: "approval-box.version.v1", version: VERSION, capabilities: ["bellteam-requester-wake", "use-hosted"] }));
      return;
    }
    out(VERSION);
  },
};

/** コマンドごとに受け付ける引数（values は次の1語を値に取る）。知らない引数は、何も聞かず・書き換えずに断る。 */
const ACCEPTS: Record<string, { flags?: string[]; values?: string[]; words?: string[] }> = {
  setup: { flags: ["--no-instructions", "--no-register", "--no-test", "--yes", "--rebind"], values: ["--server", "--token", "--only", "--name"] },
  uninstall: { flags: ["--yes"] },
  pair: { flags: ["--json", "--v1", "--rebind"], values: ["--server", "--name"], words: ["status"] },
  register: { flags: ["--instructions"], values: ["--targets"] },
  daemon: { flags: ["--hosted"] },
  version: { flags: ["--json"] },
};

function unknownArgument(): string | undefined {
  // これらは自分で引数を確かめ、契約どおり 1 で終わる。
  if (["harness-entries", "connection", "use-hosted"].includes(command)) return undefined;
  const { flags = [], values = [], words = [] } = ACCEPTS[command] ?? {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (values.includes(arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return arg;
    } else if (!flags.includes(arg) && !words.includes(arg)) return arg;
  }
  return undefined;
}

const has = (...names: string[]) => argv.some((arg) => names.includes(arg));
// --help と --version は、どのコマンドに付けても表示だけして 0 で終わる。
if (command === "help" || has("--help", "-h")) { help(); process.exit(0); }
if (has("--version", "-V", "-v")) { out(VERSION); process.exit(0); }
const run = commands[command];
if (!run) { help(); process.exit(2); }
const unknown = unknownArgument();
if (unknown !== undefined) {
  process.stderr.write(tr(`approval-box: ${command} の引数 ${unknown} は使えないか、値がありません。approval-box --help を見てください。\n`, `approval-box: unknown argument or missing value for ${command}: ${unknown}. See approval-box --help.\n`));
  process.exit(2);
}
try {
  await run();
} catch (error) {
  process.stderr.write(`approval-box: ${(error as Error).message}\n`);
  process.exit(1);
}
