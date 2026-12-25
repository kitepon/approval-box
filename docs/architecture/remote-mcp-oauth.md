# Remote MCP authorization (OAuth 2.1): contract, functions, data flow and states

Status: design draft for audit (chart approval-box/sec319-oauth-mcp-20261225, o1 -> o2), 2026-12-25. **Not implemented.** Fixes SEC-319. Today `/mcp` accepts a pre-issued connection token ([api.md](../api.md)).

Sources: MCP Authorization revision 2026-07-28, OAuth 2.1 draft, RFC 9728, RFC 8414, RFC 8707, RFC 9207, draft-ietf-oauth-client-id-metadata-document-03 (CIMD).

## 0. Open ruling: who approves (read first)

The request asked for consent on the signed-in Web session. The Web browser is a **child** device, and the running rule (Owner, 2026-11-24; server: child `POST /v1/pairing/:id/claim` and `POST /v1/tokens` -> 403 `parent_required`) is that only a parent device approves an AI connection.

| | A (drawn below, recommended) | B (the request as worded) |
|---|---|---|
| Approval | parent app scans the QR (or types the 8-character code) on the authorization page and presses the existing connect button | the signed-in Web child presses a button on the authorization page |
| Owner rule of 11/24 | kept | must be changed by the Owner: a child could create a long-lived AI connection |
| Web sign-in needed | no | yes (Web sign-in itself needs a phone QR the first time) |
| Repo B change | none | none |
| New user auth | none (the parent's existing signed request) | none (the child's existing signed request) |

B changes only section 3 and the `approve` rows of section 5: page requires sign-in; `POST /v1/oauth/requests/:id/approve|deny` (signed, child allowed) creates the same `connections` row. No pairing row or code.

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
| Wait page | web pages/OAuthWait.tsx (public, no sign-in) | fragment -> shows client name, redirect host, QR of `/pair?c=CODE`, code, expiry, cancel | expired/unknown: text, no redirect |
| Approval | server/accounts.ts `claimPairing` / `rejectPairing` (existing routes, unchanged wire) | parent signed request -> `connections` row (`kind='device'`, label `client_name（redirect host）` up to 100 chars, `clients=[]`, `token_hash=null`) | child 403 `parent_required` |
| Token | server/oauth.ts | code or refresh token -> access + refresh | RFC 6749 errors |
| Resource auth | server/remote-mcp.ts | Bearer -> `Connection` | 401 + challenge |
| Revoke | existing `DELETE /v1/connections/:id` -> `revokeConnection` also deletes grants | - | - |

## 3. Data flow

1. Client calls `/mcp` without a token -> 401 `WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource", scope="mcp"`.
2. Client reads resource metadata, then authorization server metadata.
3. Client opens `/oauth/authorize?response_type=code&client_id=<https URL>&redirect_uri&code_challenge&code_challenge_method=S256&resource&state&scope` in a browser.
4. Server validates, fetches CIMD, stores the request and a pairing row (10 minutes; same rate limiter and waiting cap as connector pairing), redirects to the wait page. The secret is in the fragment, so only that browser holds it and it is not logged.
5. The parent app scans the QR or types the code (also the path when the browser is on that same phone), sees the name with the redirect host, and connects.
6. The wait page long-polls `GET /oauth/requests/:id` (header `X-Request-Secret`). After approval the reply holds the redirect URL with `code`, `state`, `iss`; the page does `location.replace`.
7. Client exchanges the code with `code_verifier` and `resource`, then calls `/mcp` with the access token.

Consent UX: the user's only actions are scan and connect. No extra confirmation or warning modal.

## 4. Public contract

- `GET /.well-known/oauth-protected-resource` and `.../oauth-protected-resource/mcp` (same body): `{ resource: "<issuer>/mcp", authorization_servers: ["<issuer>"], scopes_supported: ["mcp"], bearer_methods_supported: ["header"], resource_name: "Approval Box" }`
- `GET /.well-known/oauth-authorization-server`: `{ issuer, authorization_endpoint, token_endpoint, response_types_supported: ["code"], grant_types_supported: ["authorization_code","refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["mcp"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true }`
- `GET /oauth/authorize`: `resource` required and equal to `<issuer>/mcp` (URL-normalized comparison), else `invalid_target`. PKCE `S256` required; absent or `plain` -> `invalid_request`. `scope` absent or `mcp`. Errors before the client and redirect_uri are proven are shown on the page (400, no redirect); later errors redirect with `error`, `state`, `iss`.
- `GET /oauth/requests/:id`, `POST /oauth/requests/:id/cancel` (page only, `X-Request-Secret`): `{ status: "waiting" | "approved" | "denied" | "expired", client_name, redirect_host, loopback, code, qr_url, expires_at, redirect? }`.
- `POST /oauth/token` (`application/x-www-form-urlencoded`, public clients, `cache-control: no-store`):
  - `authorization_code`: `code, client_id, redirect_uri, code_verifier, resource` -> `{ access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope: "mcp" }`
  - `refresh_token`: `refresh_token, client_id, resource?` -> the same shape with a new pair.
- `POST /mcp`: accepts (1) an unexpired OAuth access token whose grant resource is `<issuer>/mcp` and whose connection is not revoked, or (2) a grandfathered connection token. Anything else -> 401 with the challenge of step 1, plus `error="invalid_token"` when a token was sent. **A connection token issued after the cutoff cannot authenticate `/mcp`.** `/connector/v1` is unaffected.
- Not provided: DCR (RFC 7591, deprecated by MCP 2026-07-28), pre-registration, RFC 7009 revocation endpoint, `private_key_jwt`, custom-scheme redirect URIs, CORS.

Lifetimes: request 10 min; code 60 s, single use; access 1 h; refresh 90 days from last use, rotated on every use. Stored as SHA-256 hashes only.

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
| approved | page reads status | approved; issues a code (a re-read replaces the unused code) |
| approved | code exchanged | used (grant created) |
| approved | 10 min without exchange | expired; the hourly sweep revokes the orphan connection |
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
| active | refresh with a used token (replay) | revoked, connection revoked |
| active | refresh with other client_id or resource | active (`invalid_grant` / `invalid_target`) |
| active | 90 days without refresh | expired; hourly sweep revokes the connection |
| active | disconnect: `DELETE /v1/connections/:id` from any device | revoked (tokens deleted in the same write) |
| active | account deletion, keyholes `emptied`, 90-day entry retention | erased (cascade) |
| active | entries joined / moved | active (follows `connections.user_id`) |
| revoked / expired | any token use | 401 / `invalid_grant`; exit = authorize again |

A lost refresh response followed by a retry counts as replay; the exit is authorizing again. A new authorization is a new connection: it does not see the old connection's requests, and a call-bridge designation (`CALL_BRIDGE_CONNECTIONS`) must name the new id.

## 6. Errors and limits

- Authorization page sends `content-security-policy: frame-ancestors 'none'`.
- `/oauth/authorize` and `/oauth/token` are rate limited per source.
- Code relay (someone sends their own QR to the owner of an account) is the same risk as connector pairing today. Bounded by: 10-minute life, the redirect host in the name on the approval screen, and the code going only to that client's registered redirect_uri. **The app's approval text still speaks of `setup`**; changing it would be a Repo B change and is not part of this design.
- Loopback redirect URIs cannot prove which local program receives the code; the wait page shows a warning line for them.

## 7. CIMD fetch (SSRF limits)

- client_id: `https`, path other than `/`, no userinfo, fragment, query or dot segments, at most 2048 chars, not this server's host.
- Resolve once, refuse unless every address is globally routable (RFC 6890 special-use refused), connect to the checked address (no rebinding).
- No redirects, status 200 only, JSON, at most 5 KB, 5 s total. No cache (fetched once per authorize).
- Document: `client_id` identical to the URL; `client_name` and `redirect_uris` present; no secret; `token_endpoint_auth_method` absent or `none`.
- redirect_uri: exact match; `https`, or `http` on `127.0.0.1` / `[::1]` / `localhost` with any port.

## 8. Storage and migration

One new DB migration:

- `connections.mcp_legacy integer not null default 0`; the migration sets 1 on every existing row. This is the cutoff: no date setting, nothing for users to do.
- `oauth_requests(id, pairing_id -> pairings cascade, secret_hash, client_id, client_name, redirect_uri, code_challenge, state, code_hash, code_expires_at, used_at, grant_id, expires_at)`. The resource is not stored: only one is accepted.
- `oauth_grants(id, connection_id -> connections cascade unique, client_id, resource, created_at)`
- `oauth_tokens(token_hash, grant_id -> oauth_grants cascade, kind, expires_at, used_at)`
- `claimPairing`: when the pairing belongs to an OAuth request, insert the connection with `token_hash = null` and keep no bearer in `pairings.token`.
- The hourly OAuth sweep (orphan and expired-grant revocation) runs before `accounts.prunePairings()`, whose cascade removes old request rows.

## 9. Other work in the implementation task

Web catalog strings for the wait page in all 43 locales, Light and Dark from the existing CSS; api.md and README function row; tests for every row of section 5, both well-known files unchanged, grandfathered vs new connection token on `/mcp`, OAuth token refused on `/connector/v1`, CIMD refusal cases.

## 10. Consequences to accept

- A client that can only send a fixed Bearer (no OAuth) or only registers by DCR can no longer make a **new** remote connection. Existing ones keep working. Which shipping clients support CIMD was not confirmed from a primary source; verify with the intended clients (including GrokBot) before release, and add DCR only if one of them needs it.
