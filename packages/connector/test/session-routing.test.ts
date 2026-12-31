import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as steer from "aiterm-steer-delivery";
import { PROFILE } from "../src/profile.ts";
import { writeJsonFile } from "../src/config.ts";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, tries = 150) {
  for (let i = 0; i < tries; i++) { if (check()) return; await delay(20); }
  assert.fail(`配送が${tries / 50}秒以内に進みませんでした`);
}

for (const scenario of ["reroute", "fetched", "already-emitted", "claimed", "journal-lost"] as const) {
  test(`実デーモン: 旧会話のqueuedを${scenario}後に二重配送しない`, async t => {
    const root = mkdtempSync(join(tmpdir(), "ab-routing-"));
    const profile = { ...PROFILE, config_root: () => root, state_root: () => join(root, "state") };
    const old = steer.openChannel(profile, null); const next = steer.openChannel(profile, null);
    const deliveryId = randomUUID();
    await steer.sendToChannel(profile, old.channel_id, deliveryId, "answer");
    if (scenario === "already-emitted") await steer.receiveFromChannel(profile, old.channel_id, { wait_ms: 0 });
    if (scenario === "claimed") writeJsonFile(join(steer.channelRoot(profile), old.channel_id, "claims", `${deliveryId}.json`), { state: "sending" });
    const journal = join(root, "state", "deliveries.json");
    // journal-lost: 本文は受信箱にあるのに控えが無く、サーバーは同じchannel・同じ配送IDのまま待っている。
    if (scenario !== "journal-lost") writeJsonFile(journal, { "K-TEST": { delivery_id: deliveryId, channel_id: old.channel_id, harness: "grok", state: "queued", at: new Date().toISOString() } });
    const reports: unknown[] = []; const streams = new Set<ServerResponse>();
    let items = scenario === "fetched" ? [] : [{ decision_id: "K-TEST", delivery_id: deliveryId, route: { channel_id: (scenario === "journal-lost" ? old : next).channel_id, harness: "grok" }, text: "answer" }];
    const server = createServer((req, res) => {
      if (req.url?.endsWith("/stream")) {
        res.writeHead(200, { "content-type": "text/event-stream" }); streams.add(res);
        res.write("event: deliveries\ndata: {}\n\n"); return;
      }
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") {
        let body = ""; req.on("data", x => body += x); req.on("end", () => { reports.push(JSON.parse(body)); items = []; res.end("{}"); });
      } else res.end(JSON.stringify({ items }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    writeJsonFile(join(root, "config.json"), { server: `http://127.0.0.1:${address.port}`, token: "isolated-test" });
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { runDaemon } from ${JSON.stringify(new URL("../src/daemon.ts", import.meta.url).href)}; await runDaemon();`], { env: { ...process.env, APPROVAL_BOX_HOME: root }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr.on("data", x => stderr += x);
    t.after(async () => {
      child.kill("SIGKILL"); for (const stream of streams) stream.destroy(); server.closeAllConnections(); server.close();
      rmSync(root, { recursive: true, force: true });
    });
    const recorded = () => existsSync(journal) ? JSON.parse(readFileSync(journal, "utf8")) : {};
    await until(() => {
      const entry = recorded()["K-TEST"];
      // 配送先はsendingの保存時点で替わる。受信箱へ保存を終えたqueuedまで待つ。
      if (scenario === "journal-lost") return entry?.channel_id === old.channel_id && entry.state === "queued";
      return scenario === "reroute" ? entry?.channel_id === next.channel_id && entry.state === "queued" : !entry;
    });
    if (scenario === "journal-lost") {
      // 送り直しは本文を足さず、失敗とも報告しない。会話へ出た後に delivered と報告する（次の見回りは2秒おき）。
      const received = await steer.receiveFromChannel(profile, old.channel_id, { wait_ms: 0 });
      assert.equal(received.outcome === "delivered" && received.deliveries.length, 1, stderr);
      await until(() => reports.length > 0, 300);
      assert.deepEqual(reports, [{ state: "delivered" }]);
      assert.equal((await steer.receiveFromChannel(profile, old.channel_id, { wait_ms: 0 })).outcome, "timeout");
    } else if (scenario === "reroute") {
      assert.equal(steer.channelDeliveryState(profile, old.channel_id, deliveryId), "withdrawn", stderr);
      const received = await steer.receiveFromChannel(profile, next.channel_id, { wait_ms: 0 });
      assert.equal(received.outcome, "delivered");
      // 届く文には、AIが自分で呼ぶ道具での確かめ方が付く。
      assert.equal(received.outcome === "delivered" && received.deliveries[0]!.text, 'answer\n確かめる時は、Approval Boxの get_decision を decision_id="K-TEST" で呼ぶと、同じ答えが返ります。');
      assert.equal((await steer.receiveFromChannel(profile, old.channel_id, { wait_ms: 0 })).outcome, "timeout");
      for (const stream of streams) stream.write("event: deliveries\ndata: {}\n\n");
      await delay(50);
      assert.equal((await steer.receiveFromChannel(profile, next.channel_id, { wait_ms: 0 })).outcome, "timeout");
    } else {
      assert.equal((await steer.receiveFromChannel(profile, next.channel_id, { wait_ms: 0 })).outcome, "timeout", stderr);
      if (scenario === "fetched") assert.equal(steer.channelDeliveryState(profile, old.channel_id, deliveryId), "withdrawn");
      else assert.deepEqual(reports, scenario === "claimed" ? [{ state: "unknown", detail: "配送先の変更前に受け口が本文を取得しました。再送しません" }] : [{ state: "delivered" }]);
    }
  });
}

test("実デーモン: 報告先の申請が無い（404）なら控えを消し、2秒ごとに送り直さない（t33）", async t => {
  const root = mkdtempSync(join(tmpdir(), "ab-gone-"));
  const journal = join(root, "state", "deliveries.json");
  writeJsonFile(journal, { "K-GONE": { delivery_id: randomUUID(), channel_id: "c-gone", harness: "grok", state: "report", result: "delivered", at: new Date().toISOString() } });
  let posts = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith("/stream")) { res.writeHead(200, { "content-type": "text/event-stream" }); return; }
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") { posts++; res.statusCode = 404; res.end(JSON.stringify({ error: { code: "not_found", message: "この申請は見つかりません" } })); }
    else res.end(JSON.stringify({ items: [] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  writeJsonFile(join(root, "config.json"), { server: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "isolated-test" });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { runDaemon } from ${JSON.stringify(new URL("../src/daemon.ts", import.meta.url).href)}; await runDaemon();`], { env: { ...process.env, APPROVAL_BOX_HOME: root }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; child.stderr.on("data", x => stderr += x);
  t.after(() => { child.kill("SIGKILL"); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });
  await until(() => existsSync(journal) && !JSON.parse(readFileSync(journal, "utf8"))["K-GONE"], 300);
  await delay(4500); // 次の見回り（2秒おき）を2回待っても送り直さない
  assert.equal(posts, 1, stderr);
  assert.match(stderr, /報告先の申請がありません（not_found）/);
});

for (const wakes of [false, true]) {
  test(`実デーモン: 会話が終わっていて${wakes ? "自分で起こす時はreleasedを付けない" : "起こす相手が無い時はreleasedを付けて返す"}`, async t => {
    const root = mkdtempSync(join(tmpdir(), "ab-release-"));
    const profile = { ...PROFILE, config_root: () => root, state_root: () => join(root, "state") };
    const channel = steer.openChannel(profile, null);
    writeJsonFile(join(steer.channelRoot(profile), channel.channel_id, "closed.json"), { reason: "session_end", at: new Date().toISOString() });
    if (wakes) writeJsonFile(join(root, "state", "bellteam-requesters", `${channel.channel_id}.json`), { bot_id: "bot-test" });
    const reports: Record<string, unknown>[] = [];
    let items = [{ decision_id: "K-END", delivery_id: randomUUID(), route: { channel_id: channel.channel_id, harness: "grok" }, text: "answer" }];
    const server = createServer((req, res) => {
      if (req.url?.endsWith("/stream")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("event: deliveries\ndata: {}\n\n"); return; }
      res.setHeader("content-type", "application/json");
      if (req.method === "POST") { let body = ""; req.on("data", x => body += x); req.on("end", () => { reports.push(JSON.parse(body)); items = []; res.end("{}"); }); }
      // fetched: the daemon drops the wake without sending to a real BellTeam.
      else res.end(JSON.stringify(req.url?.includes("purpose=wake") ? { status: "answered", delivery: "fetched" } : { items }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    writeJsonFile(join(root, "config.json"), { server: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: "isolated-test" });
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { runDaemon } from ${JSON.stringify(new URL("../src/daemon.ts", import.meta.url).href)}; await runDaemon();`], { env: { ...process.env, APPROVAL_BOX_HOME: root }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr.on("data", x => stderr += x);
    t.after(() => { child.kill("SIGKILL"); server.closeAllConnections(); server.close(); rmSync(root, { recursive: true, force: true }); });
    await until(() => reports.length > 0, 300);
    assert.equal(reports[0]!.state, "failed", stderr);
    assert.equal(reports[0]!.released, wakes ? undefined : true, stderr);
  });
}
