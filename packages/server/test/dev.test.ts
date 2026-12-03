import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertLoopback, startDevServer } from "../src/dev.ts";

test("assertLoopback accepts loopback http URLs and rejects everything else", async () => {
  assert.equal(assertLoopback("http://127.0.0.1:8788").hostname, "127.0.0.1");
  assert.equal(assertLoopback("http://localhost:8788").hostname, "localhost");
  assert.equal(assertLoopback("http://[::1]:8788").hostname, "[::1]");
  for (const bad of ["https://approval-box.kitepon.dev", "http://192.168.1.2:8788", "not-a-url"]) {
    await assert.rejects(startDevServer({ port: 0, publicUrl: bad, dataDir: join(tmpdir(), "never-made") }), /loopback|not a URL/);
  }
});

test("dev server starts on loopback with keyholes and pcOffer=false hides peer_channel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-dev-"));
  const s = await startDevServer({ port: 0, dataDir: dir, pcOffer: false, log: () => {} });
  try {
    const cfg = await (await fetch(`${s.url}/v1/auth/config`)).json() as { library_login: boolean; peer_channel: boolean };
    assert.equal(cfg.library_login, false);
    assert.equal(cfg.peer_channel, false);
    assert.equal((await fetch(`${s.url}/auth/v1/signin/nonce`, { method: "POST" })).status, 404);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
