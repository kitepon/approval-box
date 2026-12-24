import { test } from "node:test";
import assert from "node:assert/strict";
import { coalesce } from "../src/coalesce.ts";

test("coalesce: one load per key, one trailing load for a burst, and a silent load is not waited for", async () => {
  let key = "1", t = 0;
  const loads: ((v: number) => void)[] = [];
  const shared = coalesce(() => new Promise<number>((r) => loads.push(r)), () => key, 30_000, () => t);
  const a = shared(), b = shared();
  assert.equal(loads.length, 1);
  key = "2"; const c = shared(); key = "3"; const d = shared();
  assert.equal(loads.length, 1);
  loads[0]!(10);
  assert.deepEqual(await Promise.all([a, b]), [10, 10]);
  await new Promise((r) => setImmediate(r));
  assert.equal(loads.length, 2);
  loads[1]!(20);
  assert.deepEqual(await Promise.all([c, d]), [20, 20]);
  void shared(); t = 31_000; void shared();
  assert.equal(loads.length, 4);
});
