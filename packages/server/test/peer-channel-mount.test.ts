import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDevServer } from "../src/dev.ts";
import { peerChannelOffered } from "../src/pc.ts";

test("/pc/v1 is opt-in", () => {
  for (const value of [undefined, "", "off", "1"]) assert.equal(peerChannelOffered(value), false);
  assert.equal(peerChannelOffered(" on "), true);
});

test("mounted peer-channel answers on /pc/v1 and announces peer_channel; unmounted does neither", async () => {
  for (const pcOffer of [true, false]) {
    const dataDir = mkdtempSync(join(tmpdir(), "abx-pc-mount-"));
    const s = await startDevServer({ dataDir, port: 0, pcOffer, log: () => {} });
    try {
      const cfg = await (await fetch(`${s.url}/v1/auth/config`)).json() as { peer_channel: boolean };
      assert.equal(cfg.peer_channel, pcOffer);
      assert.equal((await fetch(`${s.url}/pc/v1/registry`)).status, pcOffer ? 401 : 404);
    } finally { await s.close(); rmSync(dataDir, { recursive: true, force: true }); }
  }
});
