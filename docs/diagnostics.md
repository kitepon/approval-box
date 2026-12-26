# Apple application diagnostics and BugHub

POST `/v1/diagnostics` requires a valid application Bearer session. Keep events in the application's persistent outbox before login; send them after login. Never attach authentication material to the event. Diagnostic uploads and their failures must be excluded from diagnostic capture.

Send `Content-Type: application/json` and `Idempotency-Key: <event_id>`. The key may be omitted; when present it must equal the event ID. One event per request, maximum 16 KiB including JSON whitespace. The schema in `packages/server/src/diagnostics.ts` is the exact allowlist; unknown object fields and unknown enum values return 400. No message, request/response body, raw URL, raw MetricKit JSON, symbol name, session, token, attachment content, or arbitrary string is accepted outside the bounded impact assessment described below.

API v0.31 also accepts the fixed `error_domain: "UNErrorDomain"` for UserNotifications errors. Send this value only when the original error has that domain; keep its numeric code. Do not replace an old `other` domain using the code alone, and do not send arbitrary domain strings or `NSError.userInfo`. `notifications.authorization` errors with no impact assessment retain the existing `high` fallback; neither this fallback nor an error code proves a product defect or a person's permission choice. Normal denial and an authorization API throwing an error are different outcomes. Record only observed authorization state, registration progress, UI effects and recovery in the bounded impact assessment when available; keep recovery unknown when it was not observed. Schema version remains 1, and existing receipts, fingerprints and stored originals are unchanged.

API v0.34 also accepts the single fixed Apple authorization domain `com.apple.AuthenticationServices.AuthorizationError` (`ASAuthorizationErrorDomain`). Preserve that value and the numeric code only when present in the original error. Arbitrary domains, including `AKAuthenticationError`, and `NSError.userInfo` remain rejected. A new `processing_failed` / `auth.apple` diagnostic with this domain is stored separately from legacy `other` with the same code. This reporting change leaves old originals, receipts, groups, fingerprint rules, fallback severity and schema version 1 unchanged. A code alone does not establish cancellation or root cause; OS authorization completion does not establish a successful server login or application session recovery.

```json
{
  "event_id": "7198e131-f0ae-43d9-82cf-1b35eb7b9c1a",
  "occurred_at": "2026-10-04T23:00:00.000Z",
  "code": "decoding_failed",
  "module": "api",
  "app_version": "0.1.0(14)",
  "device_type": "iPhone",
  "os_version": "27.0.0",
  "diagnostic_log": {
    "operation": "decisions.list",
    "http_method": "GET",
    "http_status": 200,
    "response_format": "json",
    "error_domain": "DecodingError",
    "decoding_kind": "typeMismatch",
    "decoding_path": ["items", 0, "status"],
    "user_visible": true
  }
}
```

Top-level fields and `diagnostic_log.operation` / `user_visible` are required. All other log fields are optional. `occurred_at` needs an ISO 8601 timezone; timestamps over one day in the future are rejected. OS version is numeric major.minor.patch; app version is numeric major.minor.patch(build). MetricKit stack frames contain only `binary_uuid` (UUID), `offset` (nonnegative safe integer) and optional `sample_count` (nonnegative safe integer, only when the source provides it), with at most 32 frames. Frames without sample counts are accepted; clients must not invent counts or drop these frames. `decoding_path` contains at most 32 allowlisted keys or nonnegative integer indices; unknown keys must be converted to `other` on the client. Integer bounds are ±9007199254740991. Hang duration is a finite nonnegative number of milliseconds within the same upper bound.

Initial response: HTTP 202 `{"event_id":"<UUID>","accepted":true,"duplicate":false}`. The same event and canonically identical parsed payload returns HTTP 202 with `duplicate:true`; JSON object key order does not matter. Changing an existing event's payload returns 409. Event identity is `event_id`; the server stores no user ID with raw events, receipts or aggregates (schema 13). Receipt hashes survive raw-log eviction and process restarts. Account deletion does not change diagnostics, because they are not linked to an account. Duplicate retries do not change counters, latest diagnostics, or resolution status. A new event automatically reopens its fingerprint.

Limits: 60 new events per user per UTC hour (counted in server memory only, never stored, and reset when the server restarts) and 1000 overall per UTC hour; 429 with `Retry-After: 3600`. Raw events: 30 days / latest 10000 rows. BugHub aggregates: 120 days since last receipt / at most 500 fingerprints. A new fingerprint beyond this cap is rejected with 429, so BugHub's limit=500 never silently hides a group. Receipt hashes (event ID and payload hash only) are kept to block replays. Latest sanitized aggregate payload remains for 120 days. Event received time, rather than client event time, drives retention and BugHub `last_seen`.

Severity is computed by the server: crash=fatal; API/decoding/processing/hang=high; cancelled with `user_visible:true` or `cancellation:unexpected`=warn; remaining cancellations=info. Fingerprints hash code, module, device type, operation, HTTP method/status/format, error domain/code, decoding kind/path, cancellation, visibility, signal/exception and first binary UUID/offset. Numeric decoding indices are normalized to `[]`. Event UUID, timestamps, version, OS, frame sample count and hang duration do not split fingerprints. Binary UUID changes can still split crash groups across builds.

## BugHub admin API

Direct LAN URL in production: `http://<lan-host>:18871`. All `/api/admin/*` requests require a private/loopback peer socket address, private IP literal Host, no proxy forwarding headers, and Bearer admin key. Public host requests return 403 even with a valid key. Missing/incorrect keys return 401. Socket-less requests fail closed. This API does not trust forwarded client addresses. All admin replies disable caching.

- GET `/api/admin/logs?status=all&limit=500`: JSON array, fingerprint aggregates, status all/open/resolved, limit 1..500. Every row has fingerprint, severity, message_template, occurrence_count, last_seen, status, module, category, app_version, diagnostic_log (JSON serialized string), diagnostic_log_version (the latest application version), diagnostic_log_received_at and diagnostic_context (object). Module includes device type. diagnostic_context.diagnostic_schema_version=1 identifies the structured format; diagnostic_log_version identifies the application build that captured the diagnostic. No user ID or account token is returned.
- Add `include_group_generation=1` to GET `/api/admin/logs` to receive `group_generation` beside `occurrence_count`. Save them together as the observed baseline. The generation persists until the group is pruned. It differs if the same fingerprint starts a new group. A missing generation or one observed later cannot establish the generation of a previously saved count.
- POST `/api/admin/logs/resolve`: `{"fingerprint":"<sha256>","note":"optional operator note"}`; marks resolved idempotently. Note max 1000 characters and is stored internally, not exported as app diagnosis.
- POST `/api/admin/logs/reopen`: `{"fingerprint":"<sha256>"}`; marks open idempotently. Both respond `{"fingerprint":"<sha256>","status":"resolved|open"}`; unknown fingerprint returns 404.

### Counted receipt evidence

GET `/api/admin/logs/{fingerprint}/occurrences?after_count=N&group_generation=G` uses the existing authenticated LAN admin route. `N` and `G` must be from the same earlier aggregate observation. Supply the returned `cursor` on the next request with the same fingerprint, count and generation.

The response gives `fingerprint`, `group_generation`, `group_count`, `from_count`, `complete`, `reason`, `next_cursor`, `oldest_retained_at` and `rows`. The first page captures the upper `group_count`. Later acceptances do not enter those pages. Rows are in stable `(received_at, id)` order, at most 500 per page. The fields are `id` (integer), `received_at`, `occurred_at`, `marketing_version`, `build` (decimal text), `platform`, `operation` and `trigger`. Every row carries the original diagnostic trigger string or explicit null when none was stored. BugHub treats an omitted trigger field from an older producer as unproven for trigger-bound clauses. Times use UTC ISO 8601. `oldest_retained_at` is informational and can be null.

Each event that increments the group receives its ordinal in the same transaction as the original diagnostic. Info/recovered reference rows and duplicate deliveries receive no ordinal. Existing raw events keep their original contents. An interval spanning unrecorded ordinals is incomplete.

`complete` is true only on the last page of an `ok` response and only if every ordinal in the interval is present. Missing retained rows produce `pruned`. A missing or mismatched generation, a reversed count, or unprovable row metadata produces `ambiguous`. A continuation that no longer identifies the captured group or interval yields `cursor_expired`. BugHub rechecks the total and uses only an existing Anchor disposition that covers every row. Incomplete evidence leaves reopening on the normal path.

Without the auth module (development, CI), supply the 256-bit admin key through `DIAGNOSTICS_ADMIN_KEY` or `DIAGNOSTICS_ADMIN_KEY_FILE`. The operator helper `tools/deploy/diagnostics-admin.py` reads `APPROVALBOX_ADMIN_KEY` directly from its environment and reaches the server at `APPROVALBOX_ADMIN_URL` (default `http://127.0.0.1:18871`). Provision it using your chosen method; 1Password, its CLI, app and account are not prerequisites for the product, helper, development or CI. Never print or commit the value.

Official operator's deployment example (optional): this installation stores its admin key in 1Password and uses `op run` on the host to pass it to the container as `DIAGNOSTICS_ADMIN_KEY`. With `SECRETS_DIR` set, the container entrypoint (`tools/deploy/start-with-secrets.sh`) moves it to a 600 file on a tmpfs, points `DIAGNOSTICS_ADMIN_KEY_FILE` at it, and removes the value from the server's environment. BugHub reads the same store item. This operator also uses `op run` to populate `APPROVALBOX_ADMIN_KEY` for the helper; the helper does not invoke `op` or require that provisioning method.

App code belongs to the private apps repository maintained by Bell; server changes stay in this public repository. BugHub registration and deployment belong to Fragile. Server deployment follows the existing backup/rebuild procedure and checks APNs and call-bridge startup alongside API smoke tests.

The public reverse proxy also answers 404 before forwarding for `/api/admin` and `/api/admin/*`, and for any request whose raw path (before `?`) contains `%2f`, `%5c`, a backslash, `#`, `//`, or a `.` / `..` segment (also written as `%2e`), so that the app never reads a path differently from the proxy's matcher. Query strings are not restricted. Stream `tools/deploy/block-public-admin.py` to `ssh main-server python3 -` to reproduce this deployment rule. It changes only the Approval Box virtual host, backs up the prior file, validates/reloads Caddy and restores the prior configuration on failure.

## Named app operations and client code (2026-11-21)

API v0.49 adds 32 `app.*` operation names. The Apple app sends `app.` plus the name of the AppStore function that ran the failed action, for example `app.approveDevice`, `app.lookupPairing` or `app.watchEventStream`. The exact list is `OPERATIONS` in `packages/server/src/diagnostics.ts`. `app.operation` stays accepted for builds up to 0.1.6(52), which used it for every unnamed action.

Optional `diagnostic_log.client_code` is the app's own error code (`APIError.code`), `[a-z0-9_]{1,64}`. Send it only for a failure that had no HTTP status (status 0 on the client: the request was never sent or no response arrived). A body with both `client_code` and `http_status` is refused with 400. The code joins the fingerprint only when present, so existing groups and diagnostics without it keep their fingerprints. The admin `message_template` shows it as `client_code=<code>`. A code names the client-side check that failed; it does not establish a product defect or the cause. Deploy server acceptance before shipping a build that emits these names or the field.

## Optional answer request-key digest (2026-10-27)

API v0.36 accepts optional `diagnostic_log.request_key_sha256`: exactly 64 lowercase hexadecimal characters. For an answer POST that fails with `URLError.timedOut` (`NSURLErrorDomain`, `-1001`), the native client can report the SHA256 of the exact UTF-8 bytes of the `Idempotency-Key` string it set on that request. Do not normalize case or hyphens, reconstruct the key from the body, or include the original key, answer, session, decision ID or URL. Other failures and requests omit the field. This digest is distinct from the diagnostic event ID and the diagnostic upload's own idempotency key.

The field is optional for all existing diagnostics and is excluded from fingerprints, severity and grouping rules. Retained raw diagnostics and the existing administrator projections preserve it. Do not rewrite existing outbox bodies, event IDs or received records to add it: identical retries still match their receipts, while changing a received event still conflicts. Deploy server acceptance before distributing a client that emits this field; older strict schemas reject unknown fields.

An operator can hash retained answer `idempotency.key` values for the reporting user and compare the digests. A matching saved status supplies evidence about server persistence, not client receipt or recovery. No match remains unknown: a digest only identifies the request handed to the transport, and missing records may reflect non-arrival, deletion or retention. The server adds no automatic lookup, recovery classification, new table or collector. This addition does not establish the cause or recovery of an earlier diagnostic that omitted the digest.

## Optional processing trigger (2026-10-06)

`diagnostic_log.trigger` is optional and identifies the entry point that started the business processing which produced the diagnosis. Allowed values: `initial_refresh`, `foreground_refresh`, `toolbar_refresh`, `pull_refresh`, `notification_refresh`, `login`, `answer`, `hold`, `load_more`, `events`. It is distinct from HTTP request purpose. Internal list and badge requests inherit the outer processing trigger; clients keep it per Task (TaskLocal), and omit it when unclassified. No free text, URL, ID, session or body is accepted. Unknown keys and enum values still return 400.

Trigger is excluded from fingerprints and severity; existing groups and counts continue across trigger values and omission. Raw payloads retain it; the existing admin `diagnostic_log` and `diagnostic_context` expose it for the latest event. Admin aggregates do not provide trigger-specific counts; retained raw events are needed for distributions.

Apply only to newly captured events. Never mutate existing outbox bodies or event IDs: identical retries remain duplicates, while changing a received event's trigger (including adding/removing it) returns 409. This addition does not change cancellation, retry, error display, or SSE capture exclusions.

## Independent investigation notes (2026-10-07)

An administrator can record findings, corrections and unresolved causes separately from the original diagnosis. This is an optional extension of the existing BugHub signature feed; application diagnostic uploads still reject arbitrary text and `investigation`.

`PATCH /api/admin/logs/{fingerprint}/investigation` uses the same direct-LAN socket/host, no-proxy and administrator Bearer requirements as other admin endpoints. Require `Content-Type: application/json`, a full 64-character lowercase hexadecimal fingerprint, and at most 96 KiB of UTF-8 JSON:

```json
{
  "summary": "Correction and current findings; the cause remains unconfirmed.",
  "evidence": ["https://example.test/evidence", "A timestamped reference to retained observations"]
}
```

Both fields are required. `summary` is nonempty after trimming, at most 4000 characters; `evidence` is an array of at most 20 nonempty trimmed strings, each at most 1000 characters. Lengths use JavaScript string length. Evidence can be a URL or a plain reference; the server neither fetches it nor asserts that it proves the summary. Do not include credentials, personal addresses, raw private logs or request/response bodies. These are administrator notes, not client diagnostics. Unknown fields, including caller-supplied `updated_at` or status, return 400; oversized bodies return 413, other content types 415, unknown fingerprints 404.

The response is `{"fingerprint":"<64hex>","investigation":{"summary":"...","evidence":["..."],"updated_at":"<server UTC ISO timestamp>"}}`. Each PATCH replaces the note's summary and evidence and sets its update time on the server. No note deletion or diagnostic-state change is implied.

`GET /api/admin/logs` includes the same optional `investigation` object on that fingerprint. It is omitted when never saved. The existing array format and all diagnostic fields remain unchanged. BugHub must store and display this separately from the raw diagnostic and retain a previously received note when an older or unset feed omits the optional object.

DB migration 4 adds `diagnostic_investigations`, keyed to its diagnostic group, without altering existing diagnostic rows. PATCH does not change raw payloads/hashes, receipts, counters, first/last receipt times, severity, fingerprint, event ID, status or resolution notes. Identical event retries, new occurrences, resolve/reopen and database restarts retain the investigation; normal removal of an expired diagnostic group removes its associated note. Recording a cause candidate does not resolve the issue. Existing public-proxy admin blocking remains in force.


## Communication handling and impact assessment (API v0.26)

Optional fields inside `diagnostic_log`:

```json
{
  "handling": "retry_available",
  "impact_assessment": {
    "severity": "warn",
    "summary": "The answer outcome remains unknown. Input is preserved and retry uses the same idempotency key.",
    "recovery": "unknown"
  }
}
```

`handling`: `normal_cancel | reconnecting | retry_available | handling_failed | unassessed`. `impact_assessment` is strict, with required `severity` (`info | warn | high | fatal`), nonempty trimmed plain `summary` of at most 1000 JavaScript characters, and `recovery` (`recovered | unrecovered | unknown`). The source must supply observed impact, expected versus actual application handling and unresolved parts in its summary; never send secrets, user input, response bodies, raw URLs or arbitrary exception messages. This is an assessment, not proof of an environment cause or an application defect. Missing handling means unassessed; missing assessment preserves the legacy severity rather than guessing a lower impact from visibility, error code or count. Sources must not assign info merely because impact is unknown. Severe environment impact still merits high/fatal; repair ownership is a separate decision.

Only reference events with **all** of these are retained as raw diagnostics/receipts without creating a new open repair group:
- explicit assessment severity `info`, observed absence of material harm stated in summary, and recovery `recovered`;
- `api_failed` with handling `reconnecting` or `retry_available`, or `cancelled` with handling `normal_cancel` and known `user`/`system` cancellation, or (API v0.28) `cancelled` with handling `reconnecting` or `retry_available`.

The v0.28 case covers a request cancelled by something other than the application's own task (`cancellation: unexpected`, or a system cancellation of an automatic request) that the application retried or reconnected and observed to succeed. As with `api_failed`, the recovery must be observed before the event is assessed: an unassessed, unrecovered or `handling_failed` cancellation still registers. `normal_cancel` keeps requiring a known `user`/`system` cancellation.

The server validates the typed conditions, while the source owns the truth of the observation. Merely catching an error, displaying a retry button, continuing reconnect attempts or having `user_visible=false` is not evidence of recovery or no harm. Initial network failures with recovery not yet known remain unassessed/investigation; assess after observed recovery. `handling_failed`, unknown cancellation/recovery and high/fatal impact remain registered even after recovery. Known normal Task cancellation can continue to be excluded by the source before upload.

A reference occurrence never touches a group, even when a matching group exists: count, last_seen, payload, severity, status and resolution fields stay as they are, and only the raw diagnostic/receipt is kept (agreed with BugHub/Fragile 2026-11-21; before, it bumped the count, which reopened done BugHub cases). It does not automatically resolve, reopen or lower an existing issue. Raw-only occurrences before group creation are diagnostic references, not repair-group occurrences. Fingerprints exclude the new assessment fields. Exact receipt hashes include them: never rewrite an existing outbox event or reuse its ID with changed assessment. Legacy events/aggregates are not backfilled or reclassified.

An assessed repair occurrence uses the source severity, not a fixed error-code severity. Existing admin GET fields remain compatible: source assessment appears in `diagnostic_log`/`diagnostic_context` and is projected into optional `investigation`. With no manual note, the source summary and handling/severity/recovery/event ID form the note. Existing manual findings remain stored unchanged; the source summary is appended when the 4000-character bound permits, otherwise added to evidence if space remains. Evidence remains at most 20 items. If the manual note uses all bounded space, the full source assessment remains in the original diagnostic fields; no manual evidence is dropped. Updates use the later source/manual timestamp. This projection does not alter administrator PATCH semantics or raw records.

Deploy this server contract before a sender uses these keys. Android and connector currently do not upload Apple diagnostics and receive no newly invented reporting path. Historical corrections require evidence and the existing authenticated management endpoints/notes; do not fabricate raw data, fingerprints or counts, or infer resolution from disappearance from the feed.


## Automatic report context (admin read projection)

The existing admin GET `message_template` is generated from the stored typed diagnostic metadata: operation, failure category, available HTTP/response/error/cancellation/crash/hang details, handling, recovery, user-visible flag, platform and app version. Missing optional details are explicitly unknown. The text describes an observation; it does not establish a product cause, the meaning of a private error code, user harm or recovery. A false `user_visible` flag is only the reported display state.

This is a read projection over already accepted data. It does not rewrite stored message templates, raw payloads, receipts, fingerprints, severity, counts, registration or open/resolved state. Missing context keeps the existing acceptance and registration behavior. No new required fields, completeness gate or ID blacklist is introduced. The remaining admin response fields and source/manual investigation handling keep their existing meanings. Existing consumers already use `message_template` as the human-readable title; no consumer schema migration is needed.
