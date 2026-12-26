// tools/deploy/block-public-admin.py を一時 HOME の Caddyfile と偽の docker で動かす（本番の Caddy に触れない）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../tools/deploy/block-public-admin.py", import.meta.url));
// Dockerfile の checks 段はこのスクリプトも python3 も持たない。
const posix = { skip: process.platform === "win32" || !existsSync(script) ? "main-server（Linux）向けの配備手順（ソース一式がある所で確かめる）" : false };
const header = "approval-box.kitepon.dev, http://approval-box.kitepon.dev {\n";
const admin = "\t@approvalbox_admin path /api/admin /api/admin/*\n\trespond @approvalbox_admin 404\n";
const noncanonical = "\t@approvalbox_noncanonical vars_regexp {http.request.orig_uri} "
  + String.raw`^[^?]*(%2[fF]|%5[cC]|\\|#|//|/(\.|%2[eE]){1,2}(/|\?|#|$))`
  + "\n\trespond @approvalbox_noncanonical 404\n";
const rest = "\treverse_proxy 192.168.1.2:18871\n}\n";
const other = "other.example {\n\trespond 200\n}\n";

function apply(before: string) {
  const home = mkdtempSync(join(tmpdir(), "approval-box-caddy-"));
  try {
    mkdirSync(join(home, "license-server"));
    writeFileSync(join(home, "license-server/Caddyfile"), before);
    writeFileSync(join(home, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const result = spawnSync("python3", [script], { env: { HOME: home, PATH: `${home}:${process.env.PATH}` }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return { after: readFileSync(join(home, "license-server/Caddyfile"), "utf8"), backups: readdirSync(join(home, "license-server")).length - 1 };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

test("公開側の遮断4行を新規に入れ、旧2行はその場で広げ、適用済みは変えない", posix, () => {
  const wanted = other + header + admin + noncanonical + rest;
  assert.deepEqual(apply(other + header + rest), { after: wanted, backups: 1 });
  assert.deepEqual(apply(other + header + admin + rest), { after: wanted, backups: 1 });
  assert.deepEqual(apply(wanted), { after: wanted, backups: 0 });
  const live = header + admin + "\t# SEC-334: comment\n" + noncanonical + rest;
  assert.deepEqual(apply(live), { after: live, backups: 0 });
});
