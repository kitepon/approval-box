import assert from "node:assert/strict";
import test from "node:test";
import { parseMarkdownBlocks, tokenizeInline } from "../src/markdown-parse.ts";

test("SafeMarkdown parses headings, lists, code fences, and keeps raw HTML & javascript: links literal", () => {
  const md = [
    "# 概要",
    "本番へ反映します。<script>alert(1)</script>",
    "",
    "- **太字** と `code` と [公式](https://approval-box.kitepon.dev)",
    "- [危険](javascript:alert(1))",
    "",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 4);
  assert.deepEqual(blocks[0], { kind: "heading", level: 1, text: "概要" });
  assert.deepEqual(blocks[1], { kind: "p", lines: ["本番へ反映します。<script>alert(1)</script>"] });
  assert.deepEqual(blocks[3], { kind: "code", text: "const x = 1;" });

  const safeTokens = tokenizeInline("**太字** と `code` と [公式](https://approval-box.kitepon.dev)");
  assert.ok(safeTokens.some((t) => t.kind === "bold" && t.text === "太字"));
  assert.ok(safeTokens.some((t) => t.kind === "code" && t.text === "code"));
  assert.ok(safeTokens.some((t) => t.kind === "link" && t.href === "https://approval-box.kitepon.dev"));

  const jsTokens = tokenizeInline("[危険](javascript:alert(1))");
  assert.equal(jsTokens.some((t) => t.kind === "link"), false);
});
