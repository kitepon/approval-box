import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("help and version exit 0; unknown flags and closed stdin fail without writing anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-cli-"));
  const run = (lang: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    input: "", encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, LANG: lang },
  });
  try {
    for (const args of [["--help"], ["-h"], ["help"], ["setup", "--help"], ["uninstall", "--help"]]) {
      const r = run("en_US.UTF-8", ...args);
      assert.equal(r.status, 0, args.join(" "));
      assert.match(r.stdout, /Register Approval Box/);
    }
    for (const args of [["--version"], ["-V"], ["setup", "--version"]]) assert.match(run("ja_JP.UTF-8", ...args).stdout, /^\d+\.\d+\.\d+/);
    for (const args of [["setup", "--bogus"], ["setup", "--yes", "--onli", "claude"], ["uninstall", "--yess"], ["setup", "--only"]]) {
      const r = run("en_US.UTF-8", ...args);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /unknown argument or missing value/);
    }
    const r = run("ja_JP.UTF-8", "uninstall");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /入力が閉じられた/);
    assert.doesNotMatch(r.stderr, /unsettled/);
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
