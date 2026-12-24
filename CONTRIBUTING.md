# Contributing

This repository holds the server (`packages/server`), the Web app (`packages/web`) and the connector (`packages/connector`). The native apps live elsewhere. Report security problems as described in [SECURITY.md](SECURITY.md).

## Setup

Node.js 22.13 or later.

```sh
npm ci
npm run build
```

## Checks

```sh
npm run typecheck
npm test                  # server and connector
npm run test:web          # Web unit tests and locale catalogs
npm run test:web:browser  # Playwright; first run: npx playwright install chromium
```

## Changes

- Keep a pull request to one complete change, with its tests.
- When behaviour or a screen changes, update the matching document under `docs/` in the same pull request.
- Web text is keyed by the Japanese source sentence; add it to every catalog (`npm run test:web` checks this).
- Contributions are accepted under the license of the package you change (see [LICENSE](LICENSE)).
