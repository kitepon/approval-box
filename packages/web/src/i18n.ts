import { addErrorCatalog, fixedErrorTranslation } from "../../server/src/errors.ts";
import { useEffect, useState } from "preact/hooks";
import { en, type MessageKey } from "./messages.ts";
import { ko, zhHans, zhHant } from "./messages-east-asian.ts";
import { LOCALES, localePath, splitLocalePath, supportedLocale, type Locale } from "../../server/src/locales.ts";
export type { Locale } from "../../server/src/locales.ts";

export type LanguagePreference = Locale | "system";
const STORAGE_KEY = "approval-box.language";
export function resolveLocale(preference: LanguagePreference, languages: readonly string[]): Locale {
  if (preference !== "system") return preference;
  for (const language of languages) {
    const supported = supportedLocale(language);
    if (supported) return supported;
  }
  return "ja";
}
function storedPreference(): LanguagePreference {
  try { const value = localStorage.getItem(STORAGE_KEY); return LOCALES.includes(value as Locale) ? value as Locale : "system"; }
  catch { return "system"; }
}
let preference = storedPreference();

type Catalog = Record<MessageKey, string>;
const catalogs: Partial<Record<Locale, Catalog>> = { en, ko, "zh-Hans": zhHans, "zh-Hant": zhHant };
const reverseMessages = new Map<string, MessageKey>();
function remember(catalog: Catalog) { for (const [key, value] of Object.entries(catalog)) reverseMessages.set(value, key as MessageKey); }
for (const key of Object.keys(en) as MessageKey[]) reverseMessages.set(key, key);
for (const catalog of [en, ko, zhHans, zhHant]) remember(catalog);
export async function loadCatalog(language: Locale) {
  if (language === "ja" || catalogs[language]) return;
  const [web, server] = await Promise.all([
    import(`./locales/${language}.json`, { with: { type: "json" } }),
    import(`../../server/src/locales/${language}.json`, { with: { type: "json" } }),
  ]);
  addErrorCatalog(language, server.default);
  catalogs[language] = web.default as Catalog;
  remember(web.default as Catalog);
}

/** The language a /<locale>/ address asks for; it wins over the stored choice and does not change it. */
export const addressLocale = () => (typeof location === "undefined" ? undefined : splitLocalePath(location.pathname).locale);
export const selectedLanguage = (): LanguagePreference => addressLocale() ?? preference;
const listeners = new Set<() => void>();
let shown: Locale = "ja";
let request = 0;
export const locale = () => shown;
/** Shows the wanted language once its catalog is here; only the newest request wins, and a failed load keeps the current one. */
function changed(): Promise<void> {
  const want = addressLocale() ?? resolveLocale(preference, typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language]);
  const mine = ++request;
  const show = (language: Locale) => {
    shown = language;
    if (typeof document !== "undefined") document.documentElement.lang = language;
    for (const notify of listeners) notify();
  };
  if (want === "ja" || catalogs[want]) { show(want); return Promise.resolve(); }
  return loadCatalog(want).then(() => { if (mine === request) show(want); }, (error: unknown) => { console.warn("language_load_failed", want, error); });
}
export function setLanguage(value: LanguagePreference) {
  preference = value;
  try { localStorage.setItem(STORAGE_KEY, value); } catch { /* Keep the choice for this page even if persistence is blocked. */ }
  if (typeof window !== "undefined") {
    const { path } = splitLocalePath(location.pathname);
    const next = value === "system" ? path : localePath(value, path);
    if (next !== location.pathname) {
      history.replaceState(history.state, "", next + location.search + location.hash);
      dispatchEvent(new PopStateEvent("popstate")); // the router reads the address again
      return Promise.resolve(); // the popstate listener below has started the change
    }
  }
  return changed();
}
/** Settles when the language of the first screen is ready (or could not be loaded). */
export let localeReady = Promise.resolve();
if (typeof window !== "undefined") {
  window.addEventListener("languagechange", () => { void changed(); });
  window.addEventListener("popstate", () => { void changed(); });
  window.addEventListener("storage", (event) => { if (event.key === STORAGE_KEY || event.key === null) { preference = storedPreference(); void changed(); } });
  localeReady = changed();
}
export function useLocale(): Locale {
  const [, update] = useState(0);
  useEffect(() => { const notify = () => update((value) => value + 1); listeners.add(notify); return () => { listeners.delete(notify); }; }, []);
  return locale();
}
/** Legal texts are Poli's: Japanese readers get the page, everyone else its English section. */
export const legalHref = (page: string) => (locale() === "ja" ? page : `${page}#en`);
export function translate(language: Locale, key: MessageKey, values: Record<string, string | number> = {}): string {
  const message: string = language === "ja" ? key : catalogs[language]?.[key] ?? key;
  // A replacement function treats user-supplied $&, braces and markup as literal text.
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) => values[name] === undefined ? placeholder : typeof values[name] === "number" ? new Intl.NumberFormat(language).format(values[name]) : String(values[name]));
}
export const t = (key: MessageKey, values?: Record<string, string | number>) => translate(locale(), key, values);
/** Getters keep module-level labels current when the language changes. */
export function labels(source: Record<string, MessageKey>): Record<string, string> {
  return Object.defineProperties({}, Object.fromEntries(Object.entries(source).map(([key, message]) => [key, { enumerable: true, get: () => t(message) }])));
}
export function relative(value: number, unit: Intl.RelativeTimeFormatUnit): string {
  return new Intl.RelativeTimeFormat(locale(), { numeric: "always" }).format(value, unit);
}
export function days(count: number): string {
  return new Intl.NumberFormat(locale(), { style: "unit", unit: "day", unitDisplay: "long" }).format(count);
}

export type UiMessage = { key: MessageKey; values?: Record<string, string | number>; cause?: string };
/** For product notices/errors only. Decision content and file names bypass translation. */
export function systemMessage(message: string | UiMessage): string {
  if (typeof message !== "string") return t(message.key, { ...message.values, ...(message.cause === undefined ? {} : { message: systemMessage(message.cause) }) });
  const key = reverseMessages.get(message);
  return key ? t(key) : fixedErrorTranslation(message, locale()) ?? message;
}
