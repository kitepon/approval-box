# Web in 43 locales

Scope: the Web app and the server's fixed text that the Web shows. The iPhone, Mac, Android and Linux apps keep their 5 languages.

## Owners and entry points

| Role | Owner | Content |
| --- | --- | --- |
| Locale registry (43) | server/src/locales.ts | `LOCALES`, `LOCALE_INFO` (nativeName, ogLocale), `supportedLocale(tag)`. Web imports it |
| Push languages (5) | server/src/locales.ts `DEVICE_LOCALES` | stored in `devices.locale`, push title prefix. No DB change |
| Server fixed text | server (ja, en, ko, zh-Hans, zh-Hant in TS; 38 locales in server/src/locales/<id>.json) | error messages, `GET /v1/onboarding` |
| Server catalog registration | server/src/catalogs.ts (server only; static JSON imports, so `tsc` copies them to dist). server/src/errors.ts stays free of node APIs because Web imports it |
| Screen text | web (5 in TS; 38 in web/src/locales/<id>.json, keys are the Japanese source) | loaded on demand |
| Web pages | server/src/web-static.ts | SPA delivery per locale path, sitemap.xml, description and Open Graph tags |
| Page description (43) | server/src/descriptions.json | the web catalogs' sentence `AIの相談に、スマホやPCから答えます。`; `npm run test:web` checks they match |
| Legal bodies | Poli (public/terms, privacy, support .html are not touched) | ja links to the page, others to `#en`; the commerce notice link goes to `/en/` |

## Data flow

```
/<locale>/ prefix -> stored choice (localStorage) -> browser languages -> ja
  -> target L -> load web + server catalogs of L (only the newest request wins) -> render, <html lang dir>, canonical, og:locale, description, og:description
               -> API Accept-Language: L -> server requestLocale (43) -> error text, /onboarding (Cache-Control: private, no-store)
GET /<locale>/... -> web-static stamps lang, dir, canonical, og:locale, hreflang (43 + x-default), description, og:title, og:description (and og:image when the web root has og.png) into index.html
POST /v1/devices: accepts any of 43; a locale outside DEVICE_LOCALES is not stored (previous value, else ja)
```

`GET /v1/onboarding` for a child device (`role=child`, a browser or a second phone) says to approve in the app on the parent device.

## supportedLocale(tag)

| Tag | Result |
| --- | --- |
| zh with Hant, or TW/HK/MO without Hans | zh-Hant |
| other zh | zh-Hans |
| es, es-ES | es |
| es with any other region | es-419 |
| fr-CA / other fr | fr-CA / fr |
| pt, pt-BR / pt with another region | pt-BR / pt-PT |
| no, nb, nn | nb |
| in | id |
| base language in the registry | that locale |
| anything else | unsupported (next preference, finally ja) |

## URLs

- ja has no prefix; the other 42 use `/<locale>/...`. `/ja` and `/ja/...` answer 301 to the unprefixed path; `/<locale>` answers 301 to `/<locale>/`.
- `/auth/<provider>/callback` is never prefixed (OAuth allowlist).
- Navigation inside the app keeps the current prefix.
- `/sitemap.xml` lists the 43 entry pages and the three legal pages. A missing file with an extension answers 404.

## Locale states

| State | Event | Next |
| --- | --- | --- |
| prefixed URL | load | that locale (stored choice unchanged) |
| unprefixed URL | load | stored choice, else browser language, else ja |
| any | picker chooses L (picker shows prefix locale, else stored choice) | store L, same screen, URL replaced with L's prefix (ja: none) |
| any | picker chooses "system" | clear the choice, remove the prefix |
| any | back / forward | resolve again from the URL |
| loading L | success and still the newest request | show L |
| loading L | failure | keep the current language (ja at startup); the next change or reload tries again |

Only the stored choice survives a restart. The first render waits for the initial catalog (or its failure).

## CI checks

pr-check runs `npm run test:web`: registry and catalogs complete, same keys and `{name}` placeholders, no empty text, no English or kana left (allow-listed names, commands and cognates), regional pairs (es/es-419, fr/fr-CA, pt-BR/pt-PT, zh-Hans/zh-Hant) not identical, no arrow glyphs, `supportedLocale` table. Server tests cover delivery headers, hreflang, sitemap and a lazy locale.
