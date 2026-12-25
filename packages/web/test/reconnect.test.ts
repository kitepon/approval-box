import assert from "node:assert/strict";
import { test } from "node:test";
import { jittered } from "../src/reconnect.ts";

test("reconnect delay: never shorter than the backoff, at most 30% longer, and spread", () => {
  assert.equal(jittered(1000, () => 0), 1000);
  assert.equal(jittered(1000, () => 0.5), 1150);
  assert.equal(jittered(60_000, () => 0.999999), 78_000);
});
