// Server only: registers the data languages. Static imports make tsc copy the JSON into dist.
import { addErrorCatalog } from "./errors.ts";
import { addOnboardingText } from "./onboarding.ts";
import type { Locale } from "./locales.ts";
import l_es from "./locales/es.json" with { type: "json" };
import l_es_419 from "./locales/es-419.json" with { type: "json" };
import l_fr from "./locales/fr.json" with { type: "json" };
import l_fr_CA from "./locales/fr-CA.json" with { type: "json" };
import l_de from "./locales/de.json" with { type: "json" };
import l_it from "./locales/it.json" with { type: "json" };
import l_pt_BR from "./locales/pt-BR.json" with { type: "json" };
import l_pt_PT from "./locales/pt-PT.json" with { type: "json" };
import l_nl from "./locales/nl.json" with { type: "json" };
import l_ru from "./locales/ru.json" with { type: "json" };
import l_uk from "./locales/uk.json" with { type: "json" };
import l_pl from "./locales/pl.json" with { type: "json" };
import l_tr from "./locales/tr.json" with { type: "json" };
import l_vi from "./locales/vi.json" with { type: "json" };
import l_th from "./locales/th.json" with { type: "json" };
import l_id from "./locales/id.json" with { type: "json" };
import l_ms from "./locales/ms.json" with { type: "json" };
import l_hi from "./locales/hi.json" with { type: "json" };
import l_bn from "./locales/bn.json" with { type: "json" };
import l_ta from "./locales/ta.json" with { type: "json" };
import l_te from "./locales/te.json" with { type: "json" };
import l_mr from "./locales/mr.json" with { type: "json" };
import l_gu from "./locales/gu.json" with { type: "json" };
import l_kn from "./locales/kn.json" with { type: "json" };
import l_ml from "./locales/ml.json" with { type: "json" };
import l_pa from "./locales/pa.json" with { type: "json" };
import l_ca from "./locales/ca.json" with { type: "json" };
import l_cs from "./locales/cs.json" with { type: "json" };
import l_da from "./locales/da.json" with { type: "json" };
import l_el from "./locales/el.json" with { type: "json" };
import l_fi from "./locales/fi.json" with { type: "json" };
import l_hr from "./locales/hr.json" with { type: "json" };
import l_hu from "./locales/hu.json" with { type: "json" };
import l_nb from "./locales/nb.json" with { type: "json" };
import l_ro from "./locales/ro.json" with { type: "json" };
import l_sk from "./locales/sk.json" with { type: "json" };
import l_sl from "./locales/sl.json" with { type: "json" };
import l_sv from "./locales/sv.json" with { type: "json" };

const catalogs = {
  "es": l_es,
  "es-419": l_es_419,
  "fr": l_fr,
  "fr-CA": l_fr_CA,
  "de": l_de,
  "it": l_it,
  "pt-BR": l_pt_BR,
  "pt-PT": l_pt_PT,
  "nl": l_nl,
  "ru": l_ru,
  "uk": l_uk,
  "pl": l_pl,
  "tr": l_tr,
  "vi": l_vi,
  "th": l_th,
  "id": l_id,
  "ms": l_ms,
  "hi": l_hi,
  "bn": l_bn,
  "ta": l_ta,
  "te": l_te,
  "mr": l_mr,
  "gu": l_gu,
  "kn": l_kn,
  "ml": l_ml,
  "pa": l_pa,
  "ca": l_ca,
  "cs": l_cs,
  "da": l_da,
  "el": l_el,
  "fi": l_fi,
  "hr": l_hr,
  "hu": l_hu,
  "nb": l_nb,
  "ro": l_ro,
  "sk": l_sk,
  "sl": l_sl,
  "sv": l_sv,
} satisfies Partial<Record<Locale, unknown>>;

for (const [locale, catalog] of Object.entries(catalogs) as [Locale, typeof l_de][]) {
  addErrorCatalog(locale, catalog);
  addOnboardingText(locale, catalog.onboarding);
}
