import * as steer from "aiterm-steer-delivery";
import { launchDaemon } from "./daemon-launch.ts";
import { sendChannelAnswer, channelAnswerState } from "./channel-delivery.ts";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { Api, ServerError } from "./api.ts";
import { admissionFile, modeFile, pcPrepared, readMode, serverOffersPeerChannel, v1Connection } from "./pc-mode.ts";
import type { DaemonApi, PeerChannelRuntime } from "./pc-daemon.ts";
import type { DaemonStatusReply } from "./local-api.ts";
import { VERSION } from "./version.ts";
import { MAX_WAKE_TRIES, type Wakes, queueWake, sendWake, wakeMessage } from "./bellteam-wake.ts";
import { type AttachmentMeta, pruneAttachments, saveAll } from "./attachments.ts";
import { LocalApi } from "./local-api.ts";
import { hostedSocket, readConfig, requireConfig, writeJsonFile } from "./config.ts";
import { PROFILE, stateRoot } from "./profile.ts";
import { runtimeEntry } from "./runtime.ts";
import { backgroundReceiverRunning } from "./background-receiver.ts";

type Delivery = { decision_id: string; delivery_id: string; route: { channel_id: string; harness: string }; text: string; attachments?: AttachmentMeta[] };
export type Entry = {
  delivery_id: string; channel_id: string; harness: string;
  state: "sending" | "queued" | "report"; result?: "delivered" | "unknown" | "failed"; detail?: string; released?: boolean; at: string;
  /** 受け口が居ないと初めて見た時刻。戻れば消す。 */
  orphaned_at?: string;
};
type Journal = Record<string, Entry>;

const lockFile = () => join(stateRoot(), "daemon.json");
const journalFile = () => join(stateRoot(), "deliveries.json");
const wakesFile = () => join(stateRoot(), "bellteam-wakes.json");
const IDLE_EXIT_MS = 30 * 60_000;
/** 結んだprocess（背景channelでは受信process）が消えてから、起動し直しを待つ時間。 */
const ORPHAN_GRACE_MS = 5 * 60_000;

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function daemonStatus(): { running: boolean; pid?: number; entry?: string } {
  if (!existsSync(lockFile())) return { running: false };
  try {
    const lock = JSON.parse(readFileSync(lockFile(), "utf8")) as { pid: number; entry: string };
    return alive(lock.pid) ? { running: true, pid: lock.pid, entry: lock.entry } : { running: false };
  } catch { return { running: false }; }
}

/** 置き場のpath（…/runtime/<版>/cli.mjs）から版を読む。ビルドしたままの dist などは null。 */
export function versionOfEntry(entry: string): number[] | null {
  // 4th number: the prerelease -pc.N (a release without it ranks above every prerelease of the same version).
  const match = /[\\/]runtime[\\/](\d+)\.(\d+)\.(\d+)(?:-pc\.(\d+))?[\\/]/.exec(entry);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : null;
}

/**
 * 動いているデーモンを自分の版に入れ替えるか。同じ置き場なら入れ替えない。
 * 相手のほうが新しい版なら入れ替えない（開いたままの古い会話のMCPが、新しいデーモンを古い版へ戻さないように）。
 */
export function shouldReplaceDaemon(runningEntry: string | undefined, myEntry: string): boolean {
  if (runningEntry === myEntry) return false;
  const running = runningEntry ? versionOfEntry(runningEntry) : null;
  const mine = versionOfEntry(myEntry);
  if (!running || !mine) return true;
  for (let i = 0; i < 4; i++) if (running[i] !== mine[i]) return running[i]! < mine[i]!;
  return true;
}

/**
 * 配送デーモンを起こすnode。長く開いた会話のMCPは、起きた後にnodeが更新されると、自分が起きた時の場所（process.execPath）が消えている
 * （Homebrewは版ごとの場所へ入れて、更新で前の版を消す）。今ある場所を引く。
 */
export function daemonNode(executable: string = process.execPath, exists: (file: string) => boolean = existsSync): string {
  return steer.liveNodeExecutable(executable, exists);
}

export type Receiver = "present" | "closed" | "gone";

/**
 * channelの本文を出せる受け口が居るか。閉じた印（SessionEnd hook）は確定。Claude Codeのprocessが印を書かずに終わると
 * （Aitermの会話替え、強制終了、再起動）印は付かず、本文は受信箱に残り、サーバーは配送待ちのまま止まっていた（2026-11-07 K-CNYUNZ、2026-10-24の2件）。
 * 結んだprocessも、同じ会話の待機（起動し直した会話のhook）も居なければ、誰も出せない。
 */
export function receiverOf(channelId: string, profile = PROFILE, running: (pid: number, startedIdentity: string) => boolean = steer.processIsRunning): Receiver {
  let channel;
  try {
    if (steer.channelClosed(profile, channelId)) return "closed";
    channel = steer.readChannel(profile, channelId);
  } catch { return "present"; } // 読めない時は諦めない。記録が無い配送は safeState が先に failed にする
  // 背景channel（Grok等）とCursorは、AIが背景で起こした受信processだけが本文を出せる。受信は一通出すと終わり、起こし直すのはAI。
  // 受信が居ない間に届いた本文は受信箱に残り、サーバーは配送待ちのまま止まっていた（2026-11-07 K-7T8TZ2/K-YF7BB8、2026-10-29 K-7USNQ6）。
  if (channel.kind === "background" || channel.kind === "cursor") return backgroundReceiverRunning(channelId, profile, running) ? "present" : "gone";
  const claude = channel.claude;
  if (!claude || running(claude.parent_pid, claude.parent_started_identity)) return "present";
  // shortcut: 待機の記録（claude-sessions/<会話>/waiter.json）は aiterm-steer-delivery の内部配置を読む。公開の口ができたら置き換える。
  try {
    const waiter = JSON.parse(readFileSync(join(steer.channelRoot(profile), "claude-sessions", claude.session_id, "waiter.json"), "utf8")) as { pid?: unknown; started_identity?: unknown };
    if (typeof waiter.pid === "number" && typeof waiter.started_identity === "string" && running(waiter.pid, waiter.started_identity)) return "present";
  } catch { /* 待機の記録が無い */ }
  return "gone";
}

/** 受け口が居ない本文を諦めるか。閉じた印は即。processが消えただけなら、起動し直しを ORPHAN_GRACE_MS の間だけ待つ。 */
export function abandoned(entry: Entry, receiver: Receiver, now = Date.now()): boolean {
  if (receiver === "present") { delete entry.orphaned_at; return false; }
  if (receiver === "closed") return true;
  entry.orphaned_at ??= new Date(now).toISOString();
  return now - Date.parse(entry.orphaned_at) >= ORPHAN_GRACE_MS;
}

/**
 * MCPが peer-channel の道を使うか。鍵と登録が無ければ今の道。あれば、いま動いているデーモンが書いた道（state/pc/mode.json）に従う。
 * デーモンが起きて道を決めるまで（10秒まで）は待つ。決まらなければ peer-channel の道として扱い、ソケットにつながらなければ daemon_unreachable の名前で失敗する。
 */
export async function useLocalApi(wait = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<boolean> {
  if (hostedSocket()) return true;
  if (!pcPrepared()) return false;
  for (let i = 0; i < 50; i++) {
    const mode = readMode();
    const status = daemonStatus();
    if (mode && status.running && mode.pid === status.pid) return mode.mode === "pc";
    await wait(200);
  }
  return true;
}

/**
 * peer-channel の道（c8c）: サーバーが peer_channel を出していて、鍵とペアリングの登録がある時だけ、申請と配送の記録を手元で持ち、
 * 答えは端末から直接受ける。どちらの道にしたかは名前付きの1行と state/pc/mode.json に出し、MCPはそれに従う（道を決めるのはデーモンだけ）。
 * 確かめられない・起こせない間は、今の道へ黙って戻らない。名前付きの行を出して時間を空けて試し直す（その間MCPは daemon_unreachable で待つ）。
 */
export async function startDaemonPeerChannel(config: { server: string; token: string }, log: (message: string) => void, pause: (ms: number) => Promise<unknown> = sleep,
  hosted?: { reason(reason: string): void; beforeStart(): Promise<void> }, status?: () => DaemonStatusReply): Promise<PeerChannelRuntime | undefined> {
  if (!pcPrepared() && (hosted || !(await carryIfOffered(config, log)))) return undefined;
  const setMode = (mode: "pc" | "server", reason: string) => writeJsonFile(modeFile(), { mode, reason, pid: process.pid, at: new Date().toISOString() });
  for (let wait = 5000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      if (!(await serverOffersPeerChannel(config.server))) {
        // --hosted は peer-channel だけで動く。今の道へは回さず、名前を出して待つ。
        if (hosted) throw Object.assign(new Error("サーバーが peer_channel を出していません"), { reason: "server_flag_off" });
        log("peer-channel の鍵と登録はありますが、サーバーが peer_channel を出していないので、今の道で動きます");
        setMode("server", "server_flag_off");
        return undefined;
      }
      let info: { connection_id: string; me: { user_id: string } };
      try { info = await new Api(config).call<{ connection_id: string; me: { user_id: string } }>("GET", "/connection"); }
      catch (error) { throw Object.assign(error as Error, { reason: error instanceof ServerError && error.status === 401 ? "connection_removed" : "server_unreachable" }); }
      const { startPeerChannel } = await import("./pc-daemon.ts"); // ネイティブのモジュール（node-datachannel）はこの道でだけ読む
      const admission = existsSync(admissionFile()) ? JSON.parse(readFileSync(admissionFile(), "utf8")) : undefined;
      await hosted?.beforeStart();
      const pc = await startPeerChannel({ server: config.server, token: config.token, connectionId: info.connection_id, account: info.me.user_id, ...(admission ? { admission } : {}), log, ...(status ? { status } : {}) });
      setMode("pc", "server_flag_on_and_admitted");
      log("peer-channel の道で動きます");
      return pc;
    } catch (error) {
      hosted?.reason((error as { reason?: string }).reason ?? "endpoint_failed");
      log(`peer-channel の道を確かめられません・起こせません（${(error as Error).message}）。${wait / 1000}秒後に試し直します`);
      await pause(wait);
    }
  }
}

/**
 * 引き継ぎ（peer-channel 契約 5.4 carry-over, 0.7.0、Owner 2026-11-28「既にQRで繋がってるのだから。再度やるのはあり得ない。」）:
 * 製品のペアリングで既につないだ接続が、鍵をまだ持たない時、読み取りなしで新しい道の鍵を結ぶ。親端末が自分で認めるまで待つ。
 * サーバーが peer_channel を出していない時、/v1 の接続、サーバーが引き継ぎを出していない（carry_off）時は偽（今の道のまま）。
 */
async function carryIfOffered(config: { server: string; token: string }, log: (message: string) => void): Promise<boolean> {
  if (v1Connection()) return false;
  try { if (!(await serverOffersPeerChannel(config.server))) return false; } catch { return false; }
  const info = await new Api(config).call<{ connection_id: string }>("GET", "/connection");
  const { carryConnection } = await import("@kitepon/peer-channel/pairing");
  const { newKeys, saveKeys } = await import("./pc-keys.ts");
  const fresh = await newKeys();
  log("前につないだ接続を、新しい道へ引き継ぎます（親端末が認めるまで待ちます）");
  try {
    const admission = await carryConnection(fresh.keys, { server: { url: config.server, headers: { authorization: `Bearer ${config.token}` } }, connectionId: info.connection_id, label: readConfig()?.device_name ?? hostname() });
    saveKeys(fresh.saved); // 認められてから置く（結び直しと同じ）
    writeJsonFile(admissionFile(), admission);
    log("新しい道へ引き継ぎました");
    return true;
  } catch (error) {
    log(`引き継げませんでした（${(error as { code?: string }).code ?? "binding_failed"}: ${(error as Error).message}）。今の道で動きます`);
    return false;
  }
}

/** 配送の報告の送り直し: 2秒から倍にして60秒まで。覚えは手元だけで、起動し直せばすぐ送る。 */
export function retryGate() {
  const held = new Map<string, { delay: number; until: number }>();
  return {
    due: (id: string, now = Date.now()) => (held.get(id)?.until ?? 0) <= now,
    failed: (id: string, now = Date.now()) => {
      const delay = Math.min((held.get(id)?.delay ?? 1000) * 2, 60_000);
      held.set(id, { delay, until: now + delay });
    },
    done: (id: string) => void held.delete(id),
    reset: () => held.clear(),
  };
}

/** つなぎ直しの待ちを最大3割ずらす（サーバーの再起動で、全部が同時につなぎ直さないように）。 */
export const jittered = (ms: number, random: () => number = Math.random) => Math.round(ms * (1 + 0.3 * random()));

/** 配送デーモンが動いていなければ起動する。利用者ごとに1つ。 */
export function ensureDaemon() {
  try {
    if (!readConfig()?.token && !hostedSocket()) return;
    const status = daemonStatus();
    if (status.running && !shouldReplaceDaemon(status.entry, runtimeEntry("cli"))) return;
    if (status.running && status.pid) { try { process.kill(status.pid); } catch { /* 既に終わっている */ } }
    mkdirSync(stateRoot(), { recursive: true, mode: 0o700 });
    launchDaemon(daemonNode(), runtimeEntry("cli"), stateRoot());
  } catch (error) {
    process.stderr.write(`approval-box: 配送デーモンを起動できません: ${(error as Error).message}\n`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * --hosted（c8h、BellTeam の本体のような監督役の下）: つながるまで、ローカルソケットで GET /status と not_paired だけを答える。
 * 2秒ごとにペアリングが置いた設定と鍵を見て、そろったら自分で peer-channel の道を起こす。今の道へは回さない。
 */
async function startHosted(log: (message: string) => void, status: DaemonStatusReply): Promise<{ config: { server: string; token: string }; pc: PeerChannelRuntime }> {
  const { serveLocal, socketPath } = await import("./local-api.ts");
  mkdirSync(join(stateRoot(), "pc"), { recursive: true, mode: 0o700 });
  const path = socketPath(stateRoot(), true); // Windows のパイプ名の乱数（pc/pipe-id）は、ここで作ってから serve する
  rmSync(path, { force: true }); // 前のデーモンが残した印（lock を持つのはこのデーモンだけ）
  let pre: import("node:net").Server | undefined = await serveLocal(null, path, () => status);
  const onStop = () => { pre?.close(); process.exit(0); };
  process.once("SIGTERM", onStop);
  process.once("SIGINT", onStop);
  let said = "";
  for (;;) {
    const config = readConfig();
    if (!config?.token || !pcPrepared()) {
      Object.assign(status, { mode: "not_paired", paired: false, reason: "not_paired" });
      if (said !== "not_paired") { log("つながっていません（approval-box pair --json でつないでください）。つながるまで not_paired で答えます"); said = "not_paired"; }
      await sleep(2000);
      continue;
    }
    Object.assign(status, { mode: "starting", paired: true, reason: "starting", server: config.server, ...(config.connection_id ? { connection_id: config.connection_id } : {}) });
    const pc = await startDaemonPeerChannel({ server: config.server, token: config.token }, log, sleep, {
      reason: (reason) => { status.reason = reason; },
      beforeStart: () => new Promise<void>((done) => { if (!pre) return done(); pre.close(() => done()); pre = undefined; }),
    }, () => status);
    if (!pc) continue; // 鍵が消えた（pcPrepared が偽になった）: 最初から
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    Object.assign(status, { mode: "pc", reason: "running" });
    return { config: { server: config.server, token: config.token }, pc };
  }
}

export async function runDaemon(options: { hosted?: boolean } = {}) {
  // 版の入れ替えでは、止められた前のデーモンが終わるまで数秒かかる。待たずに「もう動いている」と見て終わると、
  // 前のデーモンも終わってデーモンがいなくなり、次にMCPが起こすまで答えが届かない（2026-10-03 の実測）。
  for (let i = 0; i < 50; i++) {
    const other = daemonStatus();
    if (!other.running || other.pid === process.pid) break;
    await sleep(200);
  }
  const status = daemonStatus();
  if (status.running && status.pid !== process.pid) return;
  writeJsonFile(lockFile(), { pid: process.pid, entry: runtimeEntry("cli"), started_at: new Date().toISOString() });
  const log = (message: string) => process.stderr.write(`${new Date().toISOString()} ${message}\n`);
  const self: DaemonStatusReply = { schema: "approval-box.daemon-status.v1", mode: "starting", paired: false, reason: "starting", version: VERSION, pid: process.pid };
  const hostedStart = options.hosted ? await startHosted(log, self) : undefined;
  // use-hosted の席（a514n）: 申請は本体のデーモンが持つ。このデーモンは鍵も接続も持たず、そのソケットから配送待ちを読んで席の会話へ届けるだけ。
  const relay = options.hosted ? undefined : hostedSocket();
  if (relay) log(`本体のデーモンのソケット（${relay}）から配送待ちを読み、この席へ届けます`);
  const config = relay ? undefined : hostedStart?.config ?? requireConfig();
  const pc = relay ? undefined : hostedStart?.pc ?? await startDaemonPeerChannel(config!, log, sleep, undefined, () => self);
  if (pc && !hostedStart) Object.assign(self, { mode: "pc", paired: true, reason: "running", server: config!.server, ...(readConfig()?.connection_id ? { connection_id: readConfig()!.connection_id } : {}) });
  const api: DaemonApi = relay ? LocalApi.hosted(relay) : pc ? pc.api : new Api(config!);
  let journal: Journal = existsSync(journalFile()) ? (JSON.parse(readFileSync(journalFile(), "utf8")) as Journal) : {};
  const save = () => writeJsonFile(journalFile(), journal);
  let wakes: Wakes = {};
  try { if (existsSync(wakesFile())) wakes = JSON.parse(readFileSync(wakesFile(), "utf8")) as Wakes; } catch { /* 読めなければ空から */ }
  const saveWakes = () => writeJsonFile(wakesFile(), wakes);

  // 送信の途中で止まった起こし知らせは、届いたか分からない。再送しない。
  for (const [id, wake] of Object.entries(wakes)) {
    if (wake.state !== "sending") continue;
    delete wakes[id];
    log(`起こし知らせ ${id} → unknown（送信の途中で止まりました。再送しません）`);
  }
  saveWakes();

  // 前回の途中で落ちた送信は、届いたか分からない。送り直さず unknown として返す（受信箱に残っていれば待つ）。
  for (const [id, entry] of Object.entries(journal)) {
    if (entry.state !== "sending") continue;
    const current = await safeState(entry);
    if (current === "queued" || current === "emitted" || current === "sending") entry.state = "queued";
    else Object.assign(entry, { state: "report", result: "unknown", detail: "送信の途中で配送デーモンが止まりました" });
    journal[id] = entry;
  }
  save();
  try { pruneAttachments(); } catch (error) { log(`古い添付の片付けに失敗: ${(error as Error).message}`); }

  const retry = retryGate();
  const reporting = new Set<string>();
  async function report(id: string) {
    const entry = journal[id];
    if (!entry || reporting.has(id)) return;
    reporting.add(id);
    try {
      await api.call("POST", `/deliveries/${encodeURIComponent(id)}`, { state: entry.result, ...(entry.detail ? { detail: entry.detail } : {}), ...(entry.released ? { released: true } : {}) });
      delete journal[id];
      retry.done(id);
      save();
    } catch (error) {
      // 申請がもう無い（削除・期限の片付け）なら、報告は二度と通らない。控えを消し、名前付きの1行で終える（fox 0.1.26 で2秒ごとに繰り返していた、t33）。
      if (error instanceof ServerError && error.status === 404) {
        delete journal[id];
        retry.done(id);
        save();
        log(`報告先の申請がありません（not_found）。控えを消します: ${id}`);
        return;
      }
      retry.failed(id);
      log(`報告に失敗（あとで送り直す）: ${id} ${(error as Error).message}`);
    } finally {
      reporting.delete(id);
    }
  }

  /** 受信がつながり直した時は、待たせていた報告をすぐ送る。 */
  async function flushReports() {
    retry.reset();
    for (const [id, entry] of Object.entries(journal)) if (entry.state === "report") await report(id);
  }

  async function deliver(item: Delivery) {
    const existing = journal[item.decision_id];
    if (existing) return;
    // 添付は届ける前に端末へ保存し、場所を書き足す（AIがすぐ開けるように）。保存に失敗しても答えは届ける。
    // 届いた文の出どころを、AIが自分で呼ぶ道具で確かめられるようにする。作業の途中に道具の結果と一緒に届いた答えを、
    // AIが本物と扱わず採らなかった例がある（2026-10-11 K-GRELNG）。
    const verify = `\n確かめる時は、Approval Boxの get_decision を decision_id="${item.decision_id}" で呼ぶと、同じ答えが返ります。`;
    const text = (item.attachments?.length ? item.text + await saveAll(api, item.decision_id, item.attachments) : item.text) + verify;
    journal[item.decision_id] = { delivery_id: item.delivery_id, channel_id: item.route.channel_id, harness: item.route.harness, state: "sending", at: new Date().toISOString() };
    save();
    const entry = journal[item.decision_id]!;
    try {
      const result = await sendChannelAnswer(item.route.channel_id, item.delivery_id, text);
      if (result.state === "submitted") Object.assign(entry, { state: "report", result: "delivered" });
      else entry.state = "queued";
    } catch (error) {
      const e = error as { outcome_unknown?: boolean; closed?: boolean; delivery_code?: string; message: string };
      Object.assign(entry, { state: "report", result: e.outcome_unknown ? "unknown" : "failed", detail: e.closed ? e.message : `${e.delivery_code ?? "send_failed"}: ${e.message}` });
      if (e.closed && queueWake(wakes, item.decision_id, item.route.channel_id)) saveWakes();
      // 誰も受け取らず、起こしもしない時だけ、サーバーへ返す（BellTeamが届けられる）。
      if (!e.outcome_unknown) entry.released = !wakes[item.decision_id];
    }
    save();
    log(`配送 ${item.decision_id} → ${entry.state}${entry.result ? `/${entry.result}` : ""}`);
    if (entry.state === "report") await report(item.decision_id);
  }

  async function safeState(entry: Entry) {
    try { return await channelAnswerState(entry.channel_id, entry.delivery_id); } catch { return null; }
  }

  async function checkQueued() {
    for (const [id, entry] of Object.entries(journal)) {
      if (entry.state === "report") { if (retry.due(id)) await report(id); continue; }
      if (entry.state !== "queued") continue;
      const current = await safeState(entry);
      if (current === "emitted") Object.assign(entry, { state: "report", result: "delivered" });
      else if (current === "unknown") Object.assign(entry, { state: "report", result: "unknown", detail: "受け口の出力を確かめられませんでした" });
      else if (current === null || current === "withdrawn") Object.assign(entry, { state: "report", result: "failed", detail: "配送の記録が見つかりません" });
      else if (current === "queued") {
        const before = entry.orphaned_at;
        const giveUp = abandoned(entry, receiverOf(entry.channel_id));
        if (entry.orphaned_at !== before) save();
        if (!giveUp) continue;
        // 遅れて起動し直した会話が二重に受け取らないよう、未取得の本文を取り下げる。取られていたら次の確認で emitted/unknown を追う。
        if (!steer.withdrawFromChannel(PROFILE, entry.channel_id, entry.delivery_id)) continue;
        if (queueWake(wakes, id, entry.channel_id)) saveWakes();
        Object.assign(entry, { state: "report", result: "failed", released: !wakes[id], detail: entry.harness === "claude" ? "申請を出したAIの会話が終わっています" : "答えを受け取る背景の受信processが動いていません" });
      }
      else continue;
      save();
      log(`配送 ${id} → ${entry.result}`);
      await report(id);
    }
  }

  async function processWakes() {
    for (const [id, wake] of Object.entries(wakes)) {
      if (wake.state !== "pending" || (wake.next_at && Date.parse(wake.next_at) > Date.now())) continue;
      let decision: Record<string, unknown>;
      try { decision = await api.call<Record<string, unknown>>("GET", `/decisions/${encodeURIComponent(id)}?purpose=wake`); }
      catch (error) {
        if (error instanceof ServerError && error.status === 404) {
          delete wakes[id];
          saveWakes();
          log(`起こし知らせ ${id} → 不要（申請が見つかりません）`);
          continue;
        }
        wake.next_at = new Date(Date.now() + 60_000).toISOString();
        saveWakes();
        continue;
      }
      if (decision.status !== "answered" || decision.delivery === "fetched" || decision.delivery === "delivered") {
        delete wakes[id];
        saveWakes();
        log(`起こし知らせ ${id} → 不要（${decision.status}/${decision.delivery}）`);
        continue;
      }
      wake.state = "sending";
      saveWakes();
      try {
        const result = await sendWake(wake.bot_id, wakeMessage(id, String(decision.title ?? "")));
        if (result.outcome === "retry") {
          wake.tries += 1;
          if (wake.tries >= MAX_WAKE_TRIES) {
            delete wakes[id];
            saveWakes();
            log(`起こし知らせ ${id} → give_up ${wake.bot_id} ${result.detail} (${wake.tries} tries)`);
          } else {
            wake.state = "pending";
            wake.next_at = new Date(Date.now() + Math.min(10 * 60_000, 30_000 * 2 ** (wake.tries - 1))).toISOString();
            saveWakes();
            log(`起こし知らせ ${id} → retry ${wake.bot_id} ${result.detail}`);
          }
        } else {
          delete wakes[id];
          saveWakes();
          log(`起こし知らせ ${id} → ${result.outcome} ${wake.bot_id} ${result.detail}`);
        }
      } catch (error) {
        // 送信の結果が分からないまま「sending」を残さない。再送しない。
        delete wakes[id];
        try { saveWakes(); } catch { /* 次の保存で直る */ }
        log(`起こし知らせ ${id} → unknown（${(error as Error).message}）`);
      }
    }
  }

  let syncing: Promise<void> | null = null;
  let again = false;
  async function sync() {
    if (syncing) { again = true; return syncing; }
    syncing = (async () => {
      do {
        again = false;
        try {
          const { items } = await api.call<{ items: Delivery[] }>("GET", "/deliveries");
          const waiting = new Map(items.map(item => [item.decision_id, item]));
          for (const [id, entry] of Object.entries(journal)) {
            if (entry.state !== "queued") continue;
            const item = waiting.get(id);
            if (item && item.delivery_id === entry.delivery_id && item.route.channel_id === entry.channel_id) continue;
            // 再開/取得で配送先が変わった。未取得の本文だけ取り下げる。
            // 取り出しと競合した時は新しい会話へ二重に送らない。
            const withdrawn = steer.withdrawFromChannel(PROFILE, entry.channel_id, entry.delivery_id);
            if (withdrawn || !item) {
              delete journal[id];
              save();
              log(`配送 ${id} → ${withdrawn ? "withdrawn" : "resolved"}`);
            } else {
              Object.assign(entry, await safeState(entry) === "emitted"
                ? { state: "report", result: "delivered" }
                : { state: "report", result: "unknown", detail: "配送先の変更前に受け口が本文を取得しました。再送しません" });
              save();
              await report(id);
              // このsyncで取得した古い待ち一覧から送り直さない。
              waiting.delete(id);
            }
          }
          for (const item of waiting.values()) await deliver(item);
        } catch (error) {
          log(`配送待ちの取得に失敗: ${(error as Error).message}`);
        }
      } while (again);
    })();
    try { await syncing; } finally { syncing = null; }
  }

  const controller = new AbortController();
  let stopping = false;
  const releaseLock = () => {
    try {
      const lock = JSON.parse(readFileSync(lockFile(), "utf8")) as { pid: number };
      if (lock.pid === process.pid) rmSync(lockFile(), { force: true });
    } catch { /* 無ければよい */ }
  };
  // 止められたら、すぐ席（lock）を空ける。終わるまでの数秒の間に起こされた次のデーモン（待たない古い版も含む）が、
  // 「もう動いている」と見て終わってしまわないように。
  const stop = () => { stopping = true; releaseLock(); controller.abort(); void pc?.stop(); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  // --hosted は申請の置き場と端末との道だけを持つ。配送は use-hosted の席のデーモンがする（別の利用者の会話へは書けない、a514n）。
  if (options.hosted) {
    while (!stopping) await sleep(2000);
    releaseLock();
    process.exit(0);
  }

  (async () => {
    let backoff = 1000;
    while (!stopping) {
      try {
        let connected = false; // サーバーはつながった直後に一度知らせを送る
        await api.stream(() => {
          backoff = 1000;
          if (!connected) { connected = true; void flushReports(); }
          void sync();
        }, controller.signal);
      } catch (error) {
        if (stopping) break;
        log(`受信が切れました: ${(error as Error).message}`);
      }
      await sleep(jittered(backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  })();

  let idleSince = Date.now();
  let tick = 0;
  while (!stopping) {
    await sleep(2000);
    await checkQueued();
    await processWakes();
    if (++tick % 30 === 0) {
      await sync();
      // 待つものが無くなって30分たったら終わる。次の申請でMCPが起こし直す。
      try {
        const { items } = await api.call<{ items: { status: string }[] }>("GET", "/decisions");
        const open = items.some((d) => d.status === "pending" || d.status === "held");
        if (open || Object.keys(journal).length || Object.keys(wakes).length) idleSince = Date.now();
        else if (!options.hosted && Date.now() - idleSince > IDLE_EXIT_MS) stop(); // --hosted は監督役が止めるまで動く
      } catch { idleSince = Date.now(); }
    }
  }
  releaseLock();
  process.exit(0);
}
