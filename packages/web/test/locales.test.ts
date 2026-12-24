import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { LOCALES, LOCALE_INFO } from "../../server/src/locales.ts";
import { ApiError, fixedErrorTranslation } from "../../server/src/errors.ts";
import { errorMessagesEn } from "../../server/src/error-messages-en.ts";
import { errorMessagesKo, errorMessagesHans, errorMessagesHant } from "../../server/src/error-messages-east-asian.ts";
import { onboarding } from "../../server/src/onboarding.ts";
import { en } from "../src/messages.ts";
import { ko, zhHans, zhHant } from "../src/messages-east-asian.ts";
import { loadCatalog, setLanguage, t, systemMessage, legalHref } from "../src/i18n.ts";

type Strings = Record<string, string>;
const builtIn = ["ja", "en", "ko", "zh-Hans", "zh-Hant"];
const data = LOCALES.filter((locale) => !builtIn.includes(locale));
const json = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const web = (l: string): Strings => json(`../src/locales/${l}.json`);
const server = (l: string) => json(`../../server/src/locales/${l}.json`) as { messages: Strings; codes: Strings; onboarding: Strings };
const englishServer = {
  messages: errorMessagesEn,
  codes: Object.fromEntries(Object.keys(server("de").codes).map((code) => [code, new ApiError(code as ApiError["code"], "unlisted").body("en").error.message])),
  onboarding: (() => { const steps = onboarding("https://x.test", "en").find((g) => g.client === "grok")!.steps; return { pair: steps[1]!.text, phrase: steps[2]!.copy! }; })(),
};
const tokens = (s: string) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const catalogs = (): [string, Strings, Strings][] => data.flatMap((l): [string, Strings, Strings][] => {
  const s = server(l);
  return [[l, web(l), en], [`${l} server messages`, s.messages, englishServer.messages], [`${l} server codes`, s.codes, englishServer.codes]];
});

test("43 locales: one registry, one catalog pair each", () => {
  assert.equal(new Set(LOCALES).size, 43);
  assert.equal(new Set(LOCALES.map((l) => LOCALE_INFO[l].nativeName)).size, 43);
  const files = [...data].map((l) => `${l}.json`).sort();
  for (const dir of ["../src/locales/", "../../server/src/locales/"]) assert.deepEqual(readdirSync(new URL(dir, import.meta.url)).sort(), files);
});

test("catalogs have the same keys and placeholders, nothing empty, no arrow", () => {
  const onboardingKeys = Object.keys(server("de").onboarding).sort();
  for (const [name, catalog, english] of catalogs()) {
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(english).sort(), name);
    for (const [key, value] of Object.entries(catalog)) {
      assert.ok(value.trim(), `${name}: ${key}`);
      assert.deepEqual(tokens(value), tokens(english[key]!), `${name}: ${key}`);
    }
  }
  for (const l of data) assert.deepEqual(Object.keys(server(l).onboarding).sort(), onboardingKeys, l);
  for (const catalog of [en, ko, zhHans, zhHant, errorMessagesKo, errorMessagesHans, errorMessagesHant, ...data.flatMap((l) => [web(l), ...Object.values(server(l))])]) {
    assert.doesNotMatch(Object.values(catalog).join("\n"), /[\u2190-\u21ff\u27f5-\u27ff]/);
  }
});

test("no English sentence or Japanese text is left in another language", () => {
  // Names, commands and formats that stay as they are.
  const kept = /Approval Box|BellTeam|Claude Code|Codex|Cursor|Grok|Node\.js|iPhone|iPad|Mac|Android|Apple|Google Play|Google|App Store|setup_test|npx -y approval-box@latest setup|MCP|QR|\{\w+\}/g;
  for (const [name, catalog, english] of catalogs()) {
    for (const [key, value] of Object.entries(catalog)) {
      if ((english[key]!.replace(kept, "").match(/[A-Za-z]{3,}/g)?.length ?? 0) >= 2) assert.notEqual(value, english[key], `${name}: ${key}`);
      assert.doesNotMatch(value, /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u, `${name}: ${key}`);
    }
  }
});

test("the server's page description is the web catalog's sentence in all 43 languages", () => {
  const key = "AIの相談に、スマホやPCから答えます。";
  const built: Record<string, Strings> = { ja: { [key]: key }, en, ko, "zh-Hans": zhHans, "zh-Hant": zhHant };
  assert.deepEqual(json("../../server/src/descriptions.json"), Object.fromEntries(LOCALES.map((l) => [l, (built[l] ?? web(l))[key]])));
});

test("regional variants are not copies", () => {
  for (const [a, b] of [["es", "es-419"], ["fr", "fr-CA"], ["pt-BR", "pt-PT"]] as const) assert.notDeepEqual(web(a), web(b), `${a} ${b}`);
  assert.notDeepEqual(zhHans, zhHant);
});

test("a data language loads for the screen, stored errors and legal links", async () => {
  try {
    await loadCatalog("de");
    await setLanguage("de");
    assert.equal(t("設定"), web("de")["設定"]);
    assert.equal(legalHref("/terms.html"), "/terms.html#en");
    assert.equal(systemMessage("Settings"), web("de")["設定"]);
    assert.equal(fixedErrorTranslation("ログインしてください。", "de"), server("de").messages["ログインしてください。"]);
    await setLanguage("ta");
    assert.equal(t("設定"), web("ta")["設定"]);
  } finally { await setLanguage("ja"); }
  assert.equal(legalHref("/terms.html"), "/terms.html");
});
