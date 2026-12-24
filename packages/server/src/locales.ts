/** The one locale registry (docs/architecture/web-locales.md). Web imports it, so no node APIs here. */
export const LOCALES = ["ja", "en", "zh-Hans", "zh-Hant", "ko", "es", "es-419", "fr", "fr-CA", "de", "it", "pt-BR", "pt-PT", "nl", "ru", "uk", "pl", "tr", "vi", "th", "id", "ms", "hi", "bn", "ta", "te", "mr", "gu", "kn", "ml", "pa", "ca", "cs", "da", "el", "fi", "hr", "hu", "nb", "ro", "sk", "sl", "sv"] as const;
export type Locale = typeof LOCALES[number];
export const LOCALE_INFO: Record<Locale, { nativeName: string; ogLocale: string }> = {
  "ja": { nativeName: "日本語", ogLocale: "ja_JP" },
  "en": { nativeName: "English", ogLocale: "en_US" },
  "zh-Hans": { nativeName: "简体中文", ogLocale: "zh_CN" },
  "zh-Hant": { nativeName: "繁體中文", ogLocale: "zh_TW" },
  "ko": { nativeName: "한국어", ogLocale: "ko_KR" },
  "es": { nativeName: "Español (España)", ogLocale: "es_ES" },
  "es-419": { nativeName: "Español (Latinoamérica)", ogLocale: "es_419" },
  "fr": { nativeName: "Français (France)", ogLocale: "fr_FR" },
  "fr-CA": { nativeName: "Français (Canada)", ogLocale: "fr_CA" },
  "de": { nativeName: "Deutsch", ogLocale: "de_DE" },
  "it": { nativeName: "Italiano", ogLocale: "it_IT" },
  "pt-BR": { nativeName: "Português (Brasil)", ogLocale: "pt_BR" },
  "pt-PT": { nativeName: "Português (Portugal)", ogLocale: "pt_PT" },
  "nl": { nativeName: "Nederlands", ogLocale: "nl_NL" },
  "ru": { nativeName: "Русский", ogLocale: "ru_RU" },
  "uk": { nativeName: "Українська", ogLocale: "uk_UA" },
  "pl": { nativeName: "Polski", ogLocale: "pl_PL" },
  "tr": { nativeName: "Türkçe", ogLocale: "tr_TR" },
  "vi": { nativeName: "Tiếng Việt", ogLocale: "vi_VN" },
  "th": { nativeName: "ไทย", ogLocale: "th_TH" },
  "id": { nativeName: "Bahasa Indonesia", ogLocale: "id_ID" },
  "ms": { nativeName: "Bahasa Melayu", ogLocale: "ms_MY" },
  "hi": { nativeName: "हिन्दी", ogLocale: "hi_IN" },
  "bn": { nativeName: "বাংলা", ogLocale: "bn_BD" },
  "ta": { nativeName: "தமிழ்", ogLocale: "ta_IN" },
  "te": { nativeName: "తెలుగు", ogLocale: "te_IN" },
  "mr": { nativeName: "मराठी", ogLocale: "mr_IN" },
  "gu": { nativeName: "ગુજરાતી", ogLocale: "gu_IN" },
  "kn": { nativeName: "ಕನ್ನಡ", ogLocale: "kn_IN" },
  "ml": { nativeName: "മലയാളം", ogLocale: "ml_IN" },
  "pa": { nativeName: "ਪੰਜਾਬੀ", ogLocale: "pa_IN" },
  "ca": { nativeName: "Català", ogLocale: "ca_ES" },
  "cs": { nativeName: "Čeština", ogLocale: "cs_CZ" },
  "da": { nativeName: "Dansk", ogLocale: "da_DK" },
  "el": { nativeName: "Ελληνικά", ogLocale: "el_GR" },
  "fi": { nativeName: "Suomi", ogLocale: "fi_FI" },
  "hr": { nativeName: "Hrvatski", ogLocale: "hr_HR" },
  "hu": { nativeName: "Magyar", ogLocale: "hu_HU" },
  "nb": { nativeName: "Norsk bokmål", ogLocale: "nb_NO" },
  "ro": { nativeName: "Română", ogLocale: "ro_RO" },
  "sk": { nativeName: "Slovenčina", ogLocale: "sk_SK" },
  "sl": { nativeName: "Slovenščina", ogLocale: "sl_SI" },
  "sv": { nativeName: "Svenska", ogLocale: "sv_SE" },
};
/** The apps' languages: what devices.locale stores and push titles are written in. */
export const DEVICE_LOCALES = ["ja", "en", "ko", "zh-Hans", "zh-Hant"] as const;
export type DeviceLocale = typeof DEVICE_LOCALES[number];
export const isDeviceLocale = (locale: string): locale is DeviceLocale => (DEVICE_LOCALES as readonly string[]).includes(locale);

/** Explicit Chinese script wins over region. Bare Chinese uses Simplified. */
export function supportedLocale(tag: string): Locale | undefined {
  const [base, ...parts] = tag.trim().toLowerCase().split("-");
  const region = parts.find((part) => /^([a-z]{2}|\d{3})$/.test(part));
  if (base === "zh") {
    if (parts.includes("hant")) return "zh-Hant";
    if (parts.includes("hans")) return "zh-Hans";
    return region && ["tw", "hk", "mo"].includes(region) ? "zh-Hant" : "zh-Hans";
  }
  if (base === "es") return !region || region === "es" ? "es" : "es-419";
  if (base === "fr") return region === "ca" ? "fr-CA" : "fr";
  if (base === "pt") return !region || region === "br" ? "pt-BR" : "pt-PT";
  if (base === "no" || base === "nn") return "nb";
  if (base === "in") return "id";
  return LOCALES.find((locale) => locale === base);
}

/** "/de/history" -> de + "/history". Japanese has no prefix. */
export function splitLocalePath(pathname: string): { locale?: Locale; path: string } {
  const [, first = "", ...rest] = pathname.split("/");
  const locale = LOCALES.find((candidate) => candidate === first && candidate !== "ja");
  return locale ? { locale, path: `/${rest.join("/")}` } : { path: pathname };
}
export const localePath = (locale: Locale, path: string) => (locale === "ja" ? path : `/${locale}${path}`);
