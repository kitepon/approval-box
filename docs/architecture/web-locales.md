# Web in 43 locales

Scope: the Web app, the server's fixed text that the Web shows, and the server's push titles for the native apps (all 43 languages).

## Owners and entry points

| Role | Owner | Content |
| --- | --- | --- |
| Locale registry (43) | server/src/locales.ts | `LOCALES`, `LOCALE_INFO` (nativeName, ogLocale), `supportedLocale(tag)`. Web imports it |
| Push language (43) | server/src/locales.ts `LOCALES`; server/src/push.ts prefix table | stored per device in `devices.locale`; the fixed "Updated" title prefix, one entry per locale (typed, so a missing one fails typecheck) |
| Server fixed text | server (ja, en, ko, zh-Hans, zh-Hant in TS; 38 locales in server/src/locales/<id>.json) | error messages, `GET /v1/onboarding` |
| Server catalog registration | server/src/catalogs.ts (server only; static JSON imports, so `tsc` copies them to dist). server/src/errors.ts stays free of node APIs because Web imports it |
| Screen text | web (5 in TS; 38 in web/src/locales/<id>.json, keys are the Japanese source) | loaded on demand |
| Web pages | server/src/web-static.ts | SPA delivery per locale path, sitemap.xml, description and Open Graph tags |
| Page description (43) | server/src/descriptions.json | the web catalogs' sentence `AIの相談に、スマホやPCから答えます。`; `npm run test:web` checks they match |
| Legal bodies | Poli (public/terms, privacy, support .html are not touched) | ja links to the page, others to `#en`; the commerce notice link goes to `/en/` |

`devices.locale` (all 43) drives the amended-request prefix (`push.ts` Notifier), the cancel reason of a secret card closed elsewhere (`decisions.ts`) and `GET /v1/me/export`. The peer-channel `Waker` stays payload-free (`loc-key: "PC_NEW"` / `{pc: "1"}`); the native apps word it themselves.

## Data flow

```
/<locale>/ prefix -> stored choice (localStorage) -> browser languages -> ja
  -> target L -> load web + server catalogs of L (only the newest request wins) -> render, <html lang dir>, canonical, og:locale, description, og:description
               -> API Accept-Language: L -> server requestLocale (43) -> error text, /onboarding (Cache-Control: private, no-store)
GET /<locale>/... -> web-static stamps lang, dir, canonical, og:locale, hreflang (43 + x-default), description, og:title, og:description (and og:image when the web root has og.png) into index.html
POST /v1/devices {locale?} (one of the 43, else 400) -> Accounts.registerDevice (the only writer) -> devices.locale
BellTeam secret card closed elsewhere -> decisions.ts: localized(cancel reason, devices.locale of the newest device)
decision.updated (amended) -> push.ts: (prefix[devices.locale] ?? "修正") + ": " + title (title, subtitle and request text stay verbatim) -> APNs / FCM
```

`GET /v1/onboarding` for a child device (`role=child`, a browser or a second phone) says to approve in the app on the parent device.

## Device locale states (`devices.locale`)

| State | Event | Next |
| --- | --- | --- |
| none | register with L | L |
| none | register without locale | ja |
| L | register the same target with M | M |
| L | register the same target without locale | L |
| any | register with a tag outside the 43 | unchanged (400 `validation_failed`) |
| any | server restart | unchanged (stored) |
| any | schema 25 upgrade | unchanged (every row, id, target, keyhole kept) |
| L outside the old 5 | server rolled back to schema-24 code | unchanged; prefix falls back to 修正; re-registering without locale keeps L |

Schema 25 rebuilds `devices` without the 5-value `CHECK`: the zod enum at `POST /v1/devices` is the one validation, so a new locale needs no table rebuild. It runs in the migration transaction; a failure rolls back and leaves schema 24. A device that sent one of the other 38 before this release has its previous value or ja stored, until its app registers again.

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

pr-check runs `npm run test:web`: registry and catalogs complete, same keys and `{name}` placeholders, no empty text, no English or kana left (allow-listed names, commands and cognates), regional pairs (es/es-419, fr/fr-CA, pt-BR/pt-PT, zh-Hans/zh-Hant) not identical, no arrow glyphs, `supportedLocale` table. Server tests cover delivery headers, hreflang, sitemap and a lazy locale, and that the push prefix table has all 43 entries, non-empty, without arrows and without kana or Han outside ja and the two Chinese locales.
