import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("no stylesheet rule blocks selecting card text; cards are selectable and not dragged as links", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /user-select:\s*none/.test(body!));
  for (const [, selector] of blocks) assert.doesNotMatch(selector!, /\.card|request-title|\.decision|\.result|answer-text|context|markdown/, selector);
  assert.match(css, /\.card, \.card \*[^{]*\{[^}]*user-select: text/);
  assert.match(css, /a\.card \{ -webkit-user-drag: none; \}/);
});
