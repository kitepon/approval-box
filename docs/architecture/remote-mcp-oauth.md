# Remote MCP authorization (OAuth 2.1): contract, functions, data flow and states

Status: implemented (chart approval-box/sec319-oauth-mcp-20261225, design audit o2 applied), not deployed. Fixes SEC-319.

Sources: MCP Authorization revision 2026-07-28, OAuth 2.1 draft, RFC 9728, RFC 8414, RFC 8707, RFC 9207, draft-ietf-oauth-client-id-metadata-document-03 (CIMD).

## 0. Who approves

A parent device approves, as for every AI connection (Owner, 2026-11-24): the authorization page shows the pairing QR (`/pair?c=`) and the 8-character code, and the parent app claims it with its existing signed request. No Web sign-in, no new user auth, no Repo B change. The Web browser is a child device and cannot approve.

## 1. Boundary

- Product is resource server and authorization server. Issuer = `PUBLIC_URL`; the only resource = `PUBLIC_URL/mcp`.
- OAuth tokens open `POST /mcp` only. `/connector/v1`, `/v1`, `/pc/v1`, keyholes, account and parent operations never accept them (they live in their own table; an OAuth connection has `token_hash = null`).
- No login-billing, keyholes, seal, lb, Web-login or vendor change. `/.well-known/assetlinks.json` and `apple-app-site-association` unchanged. No Repo B change.
- No customer PII stored: entry id, connection id, and the client's public metadata only.
- Tokens are never forwarded upstream (`/mcp` tools call only this server's own services; call-bridge uses its own credential).

## 2. Function diagram

```mermaid
flowchart LR
  C[MCP client] -->|POST /mcp| RS[remote-mcp: authenticate]
  C -->|GET /.well-known/*| MD[oauth: metadata]
  B[User's browser] -->|GET /oauth/authorize| AZ[oauth: authorize]
  AZ -->|fetch client_id URL| CIMD[cimd fetcher]
  B --> PG[Web page /oauth/wait]
  PG -->|status, cancel| AZ
  P[Parent app] -->|existing pairing lookup / claim / reject| AC[accounts.pairing]
  C -->|POST /oauth/token| TK[oauth: token]
  RS --> DB[(SQLite)]
  AZ --> DB
  AC --> DB
  TK --> DB
  P -->|existing GET / DELETE /v1/connections| AC
```

| Function | Part (new unless said) | Input -> output | Failure / exit |
|---|---|---|---|
| Metadata | server/oauth.ts | GET -> JSON | static |
| Authorize | server/oauth.ts | query -> validated request + pairing row -> 303 to `/oauth/wait#r=<id>&s=<browser secret>` | section 6 |
| CIMD fetch | server/cimd.ts | https client_id -> `{client_name, redirect_uris}` | section 7; no redirect to the client on failure |
| Wait page | web pages/OAuthWait.tsx (public, no sign-in) | fragment -> shows the approval label (both hosts), QR of `/pair?c=CODE`, code, expiry, cancel; polls every 2 s | expired/unknown: text, no redirect; a refused authorize shows its error on this component |
| Approval | server/accounts.ts `claimPairing` / `rejectPairing` (existing routes, unchanged wire) | parent signed request -> `connections` row (`kind='device'`, label of section 6a, `clients=[]`, `token_hash=null`) | child 403 `parent_required` |
| Token | server/oauth.ts | code or refresh token -> access + refresh | RFC 6749 errors |
| Resource auth | server/remote-mcp.ts | Bearer -> `Connection` | 401 + challenge |
| Revoke | existing `DELETE /v1/connections/:id` -> `revokeConnection` also deletes grants | - | - |

## 3. Data flow

1. Client calls `/mcp` without a token -> 401 `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource", scope="mcp"`.
2. Client reads resource metadata, then authorization server metadata.
3. Client opens `/oauth/authorize?response_type=code&client_id=<https URL>&redirect_uri&code_challenge&code_challenge_method=S256&resource&state&scope` in a browser.
4. Server validates, fetches CIMD, stores the request and a pairing row (10 minutes; same rate limiter and waiting cap as connector pairing), redirects to the wait page. The secret is in the fragment, so only that browser holds it and it is not logged.
5. The parent app scans the QR or types the code (also the path when the browser is on that same phone), sees the name with the redirect host, and connects.
6. The wait page polls `GET /oauth/requests/:id` (header `X-Request-Secret`). After approval the reply holds the redirect URL with `code`, `state`, `iss`; the page does `location.replace`.
7. Client exchanges the code with `code_verifier` and `resource`, then calls `/mcp` with the access token.

Consent UX: the user's only actions are scan and connect. No extra confirmation or warning modal.

## 4. Public contract

- `GET /.well-known/oauth-protected-resource` and `.../oauth-protected-resource/mcp` (same body): `{ resource: "<issuer>/mcp", authorization_servers: ["<issuer>"], scopes_supported: ["mcp"], bearer_methods_supported: ["header"], resource_name: "Approval Box" }`
- `GET /.well-known/oauth-authorization-server`: `{ issuer, authorization_endpoint, token_endpoint, response_types_supported: ["code"], grant_types_supported: ["authorization_code","refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["mcp"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true }`
- `GET /oauth/authorize`: `resource` required and equal to `<issuer>/mcp` (URL-normalized comparison), else `invalid_target`. Bounds: `redirect_uri` at most 2048 characters, `state` at most 1024, `code_challenge` exactly 43 base64url characters. PKCE `S256` required; absent or `plain` -> `invalid_request`. `scope` absent or `mcp`. Errors before the client and redirect_uri are proven are shown on the page (400, no redirect); later errors redirect with `error`, `state`, `iss`.
- `GET /oauth/requests/:id`, `POST /oauth/requests/:id/cancel` (page only, `X-Request-Secret`): `{ status: "waiting" | "approved" | "denied" | "expired" | "used", client_name, redirect_host, loopback, expires_at, code?, qr_url?, redirect? }`, `cache-control: no-store`.
- `POST /oauth/token` (`application/x-www-form-urlencoded`, public clients, `cache-control: no-store`):
  - `authorization_code`: `code, client_id, redirect_uri, code_verifier, resource` -> `{ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope: "mcp" }`
  - `refresh_token`: `refresh_token, client_id, resource?` -> the same shape with a new pair.
- `POST /mcp`: accepts (1) an unexpired OAuth access token whose grant resource is `<issuer>/mcp` and whose connection is not revoked, or (2) a grandfathered connection token. Anything else -> 401 with the challenge of step 1, plus `error="invalid_token"` when a token was sent. **A connection token issued after the cutoff cannot authenticate `/mcp`.** `/connector/v1` is unaffected.
- Not provided: DCR (RFC 7591, deprecated by MCP 2026-07-28), pre-registration, RFC 7009 revocation endpoint, `private_key_jwt`, custom-scheme redirect URIs, CORS.

Lifetimes: request 10 min to be approved, then 10 min from the approval to exchange; code 60 s, single use; access 1 h; refresh 90 days from last use, rotated on every use. Secrets, codes and tokens are stored as SHA-256 hashes only.

**Deliberate deviation from OAuth 2.1 draft-13 section 4.3.1 (refresh replay).** A used refresh token is accepted again, from the same `client_id`, while no token issued from it has been used, or within 60 s of its first use; each acceptance issues another pair in the same grant and the earlier pairs stay valid. Any later reuse is a replay and revokes grant and connection. This lets a client retry a lost response. Limit: a stolen refresh token presented inside that window is not detected by this rule.

## 5. States (state x event -> next state)

State lives in SQLite (section 8), so a restart changes nothing; an interrupted poll or token call is retried by its caller.

### Request (`oauth_requests` + `pairings.status`)

| State | Event | Next |
|---|---|---|
| none | authorize, valid | waiting |
| none | authorize, bad client / document / redirect_uri | none (error page) |
| none | authorize, other bad parameter | none (redirect `error`) |
| waiting | consent: parent claims | approved (connection created) |
| waiting | consent: parent rejects, or page cancel | denied -> redirect `access_denied` |
| waiting | child tries to claim | waiting (403) |
| waiting | browser closed (abort) | waiting -> expired |
| waiting | 10 min | expired (page says so; client starts over) |
| approved | page reads status (also after the code's 60 s) | approved; issues a code that replaces the unused one |
| approved | page cancel | approved (no change) |
| approved | disconnect, account deletion, keyholes `emptied` | gone (row deleted) |
| approved | entries joined | approved (follows `pairings.user_id`) |
| waiting | 1000-row waiting cap evicts the pairing | gone (cascade) |
| used | page reads status | used (explicit status) |
| used | disconnect, account deletion, `emptied` | gone |
| approved | code exchanged | used (grant created) |
| approved | 10 min after approval without exchange | expired; the hourly sweep revokes the orphan connection |
| used | same code again | grant and connection revoked |
| used / denied / expired | hourly sweep | row deleted |

### Grant (one per connection)

| State | Event | Next |
|---|---|---|
| none | code + matching verifier, client_id, redirect_uri, resource | active (token issue) |
| none | wrong verifier / client_id / redirect_uri / resource | none (`invalid_grant` / `invalid_target`) |
| active | `/mcp` with live access token | active |
| active | access token expired | active (401; client refreshes) |
| active | refresh with current token | active (new pair; old refresh marked used) |
| active | refresh with a used token, nothing issued from it used yet, or within 60 s of its first use | active (another pair; earlier pair stays valid) |
| active | refresh with a used token, after 60 s and after a token issued from it was used (replay) | revoked, connection revoked |
| active | refresh with other client_id or resource | active (`invalid_grant` / `invalid_target`) |
| active | 90 days without refresh | expired; hourly sweep revokes the connection |
| active | disconnect: `DELETE /v1/connections/:id` from any device | revoked (tokens deleted in the same write) |
| active | account deletion, keyholes `emptied`, 90-day entry retention | erased (cascade) |
| active | entries joined / moved | active (follows `connections.user_id`) |
| revoked / expired | any token use | 401 / `invalid_grant`; exit = authorize again |

A retried code exchange (the response was lost) is a second use of the code: the grant and connection are revoked and the exit is authorizing again. A new authorization is a new connection: it does not see the old connection's requests, and a call-bridge designation (`CALL_BRIDGE_CONNECTIONS`) must name the new id. When the server itself revokes (replay, orphan, expired grant) it publishes `setup.updated`.

## 6. Errors and limits

- `/oauth/wait` (also under `/<locale>/`) and the 400 error page of `/oauth/authorize` send `content-security-policy: frame-ancestors 'none'`.
- `/oauth/authorize` shares the per-source limit of connector pairing (30 a minute). Over it, the answer is 303 to `/oauth/wait#error=rate_limited` (the page shows the notice and polls nothing), not JSON.
- `/oauth/wait` without `r` and `s` in the fragment shows the invalid-request state and polls nothing. An unmatched `/oauth/requests/*` path answers 404 JSON, never the Web page.
- `GET /v1/pairing/lookup` returns `os: ""` for an OAuth connection (the published native apps require a string).
- `/oauth/token` counts only **failed** calls: after 30 failures a minute from one source, further failures answer 429 `slow_down` with `Retry-After: 60`. A valid exchange or refresh is never refused, so hosted clients behind a shared address keep working.
- Code relay (someone sends their own QR to the owner of an account) is a residual risk, the same as connector pairing today: the only bounds are the 10-minute life and the parent recognising what is shown. The registered redirect_uri does not help, because the attacker controls their own client session. **The native apps' text after approval still speaks of `setup` on a PC** (the Web client's no longer does); changing it is a Repo B change and is not part of this design.
- Loopback redirect URIs cannot prove which local program receives the code; the wait page shows a warning line for them.

### 6a. Approval label

`<client_name>（<client_id host> → <redirect host>）`, for example `Claude Code（claude.ai → localhost）`. Only `client_name` is cut (to keep about 100 characters, never below 10); the hosts are never cut. Control, format (including bidi) and line characters are removed from the name, parentheses become square brackets and `→` becomes `-`, so a name cannot imitate the hosts.

## 7. CIMD fetch (SSRF limits)

- client_id: `https`, path other than `/`, no userinfo, fragment, query or dot segments, at most 2048 chars, not this server's host.
- Resolve once, refuse unless every address is globally routable (RFC 6890 special-use refused), connect to the checked address (no rebinding).
- No redirects, status 200 only, JSON, at most 5 KB, 5 s total. No cache (fetched once per authorize).
- Document: `client_id` identical to the URL; `client_name` and `redirect_uris` present; no secret. Auth method: `token_endpoint_auth_methods_supported` (list) is read first and must contain `none`; the singular `token_endpoint_auth_method` counts only when the list is absent; neither present is accepted. `grant_types` / `response_types`, when present, must include `authorization_code` / `code`. A document that is refused gets the 400 page (no redirect).
- redirect_uri: exact match; `https`, or `http` on `127.0.0.1` / `[::1]` / `localhost` with any port.

## 8. Storage and migration

One new DB migration:

- `connections.mcp_legacy integer not null default 0`; migration 24 sets 1 on every existing row. This is the cutoff: no date setting, nothing for users to do. A pairing still waiting at the migration has no connection row yet, so the connection it later makes is **not** legacy.
- `oauth_requests(id, pairing_id -> pairings cascade, secret_hash, client_id, client_name (the label), redirect_uri, code_challenge, state, code_hash, code_expires_at, used_at, grant_id, expires_at)`. The resource is not stored: only one is accepted.
- `oauth_grants(id, connection_id -> connections cascade unique, client_id, resource, created_at)`
- `oauth_tokens(token_hash, grant_id -> oauth_grants cascade, kind, expires_at, used_at, parent, spent)`: `parent` is the refresh token a pair was issued from; `spent` marks a parent once a token issued from it was used
- `revokeConnection` deletes the grant and request rows explicitly, because a revoked connection row can stay while a request is undecided.
- `claimPairing`: when the pairing belongs to an OAuth request, insert the connection with `token_hash = null` and keep no bearer in `pairings.token`.
- The hourly OAuth sweep (orphan and expired-grant revocation) runs before `accounts.prunePairings()`, whose cascade removes old request rows.

## 9. Tests

`packages/server/test/oauth.test.ts` (contract, states, limits, CIMD rules, cutoff, deletion) and `packages/web/test/browser/oauth-wait.spec.ts`.

## 10. Consequences to accept

- A client that can only send a fixed Bearer (no OAuth) or only registers by DCR can no longer make a **new** remote connection. Existing ones keep working. Which shipping clients support CIMD was not confirmed from a primary source; verify with the intended clients (including GrokBot) before release, and add DCR only if one of them needs it.
