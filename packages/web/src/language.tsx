import { t, selectedLanguage, setLanguage, type LanguagePreference } from "./i18n.ts";
import { LOCALES, LOCALE_INFO } from "../../server/src/locales.ts";

/** 言語の選び方は1つ。ログイン（S1）と設定（S8）にだけ置く。 */
export function LanguagePicker({ labelled = true }: { labelled?: boolean }) {
  const select = (
    <select aria-label={t("言語")} value={selectedLanguage()} onChange={(event) => { void setLanguage((event.target as HTMLSelectElement).value as LanguagePreference); }}>
      <option value="system">{t("システムに合わせる")}</option>
      {LOCALES.map((id) => <option key={id} value={id} lang={id}>{LOCALE_INFO[id].nativeName}</option>)}
    </select>
  );
  return labelled ? <label class="language-picker"><span>{t("言語")}</span>{select}</label> : <div class="language-picker">{select}</div>;
}
