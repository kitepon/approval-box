# Approval Box on login-billing version 1 (0.21.1): target function, data flow and states

Status: design 2.3, 2026-11-24, Nayuta (chart approval-box/switch-20261124/t02-design). Replaces design 1.x of this page (withdrawn with contract section 11 drafts 1 to 4). Source of truth for the switch; [README.md](README.md), [login-pass.md](login-pass.md) and [peer-channel-adoption.md](peer-channel-adoption.md) keep describing what runs until each step ships, and each step updates them in the same diff.

Inputs: the Owner, 2026-11-24 ~14:0x JST: 「ミントに連絡し、新しい仕組みに切り替えろ」; his scope line (12:0x JST): the library ends where our server knows a signed-in device, everything from there to the AI is ours; 「ログイン基盤自体のコードの変更の権限はお前にはない。要望があればミントへ伝えろ。」. Mint's ruling for Approval Box: /srv/bellteam/bots/bot-137fd092/docs/login-billing/rulings/approval-box.md. Library contract 1.48 sections 10 (local form) and 11 (keyholes), release v0.21.1 (merge 2cf4037). Earlier rulings still in force: content never stored on the server, only devices decrypt (2026-11-21; since 2026-11-28 e02: sealed on the server, decided content leaves once every device stored it); no Web device (2026-11-21, replaced 2026-11-28 19:28 JST: the Web is a normal child device, admitted when a phone of the same account reads its QR); the Owner is the only user and we may go to the final form at once (2026-11-22).

## 0. Boundary (who owns what)

| Part | Owner | Approval Box uses it through |
|---|---|---|
| Sign-in on every device, the paid check, device keys, admission, recovery and removal, signed requests and keyhole events | login-billing (Mint designs, Purika builds) | public API, pinned at 0.22.4 for the old pass and 0.29.3 for the keyholes and browser part in this development candidate (contract 1.66) |
| Storage of entries, keyholes and used numbers (the library's storage interface) | Approval Box server (`packages/server`, SQLite) | implements the interface the JS server part defines |
| Everything from "this request comes from a device of entry E" to the AI: connections and pairing, the peer-channel registry and sessions, push wakes, content, retention | Approval Box and peer-channel (Nayuta) | this page |

## 1. The account

- The account on our server is the library's **entry id E** (a random id the JS server part makes at start; it never changes). It replaces K everywhere on the server: connections, pairings, devices / push tokens, settings, events, the peer-channel mirror and waits.
- The peer-channel registry keeps its label (as built in t04, peer-channel 0.6.0): a snapshot's `account` is the account its genesis was made in, so the Owner's existing registry stays labelled K after the move and new registries are labelled E. The server serves and takes both under E (`moveAccount`); apps keep the label from their genesis or pc1-admit and never replace it with E.
- The server never learns the provider, subject, purchase or payment state. A request that the JS server part accepts gives `{ entry, key, role }`; nothing else identifies a person.
- Billing is unchanged (App Store and Google Play only, same product and price, no Stripe). The paid check is on each device (section 10). The Owner's account is free through each app's `freeAccounts` (SHA-256 hex of `provider:subject`), filled from his own sign-ins on the new builds.

## 2. Function diagram (target)

| Function | Part | Input -> output | Failure / exit |
|---|---|---|---|
| Device authentication on every route | server: the JS server part's signed-request check, called first in the `/v1` middleware and in `/pc/v1` authenticate | signed request -> `{ entry, key, role }` -> `userId = entry` | refused by the library: its code (401); a key in no entry: "not signed in"; wrong time: the library's retry rule |
| Start, accept an add, admit a browser (a parent's signed request with the browser's consent), leave, sign out my other devices, who am I | JS server part, mounted by Approval Box at `/v1/keys/{start,accept,admit,others,leave,me}` (base `https://approval-box.kitepon.dev/v1`, ahead of the `/v1` device check) | library wire | library codes |
| Replace an unavailable parent | client library verifies fresh same-account sign-in locally; JS server part handles `/v1/keys/{recovery,recover}` on the existing serial chain | signed read of current entry, role and parent → signed promotion of the same child key → same entry with parent role, one `removed` event for each old parent after commit | cancellation leaves the key and registration intact; a changed parent or lost reply leads to signed role readback |
| Browser recovery or handoff | Approval Box Settings calls the public BrowserDevice recovery and code authorization on its already registered key | the public auth config gives Apple and Google client identifiers for local token verification. The browser signs in again when the library asks, refreshes entry and role through `keys/me`, and gives the phone the sealed reply when approving a code | cancel or wrong account preserves the current registration. A lost recovery response is resolved by reading the signed role. An expired code is replaced on the phone. |
| Keyed join code (0.29.2) | the requesting client delegates code generation to the public library operation on its open QR request. The usual parent or a recovered parent uses the library's code answer | when the person asks for a code, `boundCode()` or `BoundCodeAsync` verifies fresh sign-in on the requesting device. The parent library checks the bound code before displaying confirmation. The reply still goes to the requesting device as a sealed link when needed | cancelling code generation leaves the QR and its request active. A keyed code made by the older release is replaced from the requesting device. Ordinary QR and keyless code retain their existing paths. |
| Swift QR app switch (0.29.3) | the Swift library retains the open join request when a UI waiter stops during an app switch | a returning app waits again on the same request and handles its incoming link using the original device key | explicitly cancelling the join closes that request |
| Edge limits | server, before the library is called | body cap (16 KiB on `/v1/keys/*`), calls per source (existing `rateLimiter`) | 413 / 429 |
| Edge limits, anonymous pairing | server, `POST /connector/v1/pairing` (no auth) | 30 calls per source per minute, body cap 16 KiB read before the JSON is parsed, at most 1000 `waiting` rows (the oldest waiting row is dropped to make room; the daily sweep removes expired rows) | 429 `rate_limited` + `Retry-After: 60` / 413 `too_large`; the cap never refuses a caller |
| Connection token | server, `POST /v1/tokens` | a parent device only (same gate as pairing claim) | child: 403 `parent_required`, no token made |
| Keyhole events | server handler of the library's events | added: nothing; removed: close that key's peer-channel sockets and drop its push token; entries joined (A into B): move every row of A to B in one transaction; entry emptied: erase every row of E (connections, mirror, push tokens, settings) | a handler failure is logged with a code and never fails the change (library rule); the next use repairs nothing silently: an orphan row of a gone entry is erased by the retention sweep |
| Retention of an entry no device reaches | server sweep (daily, existing scheduler) | `entries_seen.last_used_at` written at each accepted signed request; an entry unused for 90 days -> erase its rows and its keyholes in the same write (contract §11.7 "Keyholes go with it", Mint 2026-12-04) | none (the person signs in on the phone again as a new entry, the subscription untouched, and re-admits other devices by QR) |
| Paid check | each app (local form): `ownPurchase` on a parent, `accept` of a parent's reply on a child, `freeAccounts` | -> paid until when, kept on the device | not paid: the app shows "subscribe"; the server never refuses for payment |
| Browser device (w01) | packages/web: `BrowserDevice` + `IndexedDbKeyStore`, keysUrl `<origin>/v1/keys/` | Google (OAuth pop-up, id_token in the fragment, scope openid) or Apple (Sign in with Apple JS) in the page -> `makeRequest` -> QR (lbw1, 700 px or more, 10 minutes) -> a parent reads it and posts `keys/admit` -> the page polls `keys/me` until `{ entry, role: child }` -> every `/v1` request carries `Login-Billing-Key`; `navigator.storage.persist()` once; sign-out = `keys/leave` + delete the key | QR expired: sign in again; key gone (evicted, removed from the phone): `not_signed_in` -> the QR sign-in again; a child cannot approve a pairing (403 `parent_required`) or buy |
| Pairing an AI connection | connector shows `PC1PAIR` (code + connector key fingerprint + secret); **a parent device** scans it and claims it with a signed request; peer-channel 5.4 key binding | -> `connections` row under E, connector key in the registry | a child cannot claim (refused `parent_required`; the way out: scan with the phone) |
| peer-channel device identity | device: its own peer-channel key set (sig + seal, P-256, unchanged); server: accepts a registry key only from a signed request of a keyhole of E and drops it when that keyhole is removed | registry PUT by signed request -> mirror | not a keyhole of E: refused |
| Who an AI sends to | connector | the devices active in E's registry (peer-channel 4.3) whose keyhole is still in E (as built in t04: the server never says it at `join`; a key in no entry of E cannot open a socket of E at all, and a removed keyhole's sockets are closed, so only a keyhole of E reaches the connector) | none listed: `no_device` as today |
| Migration of the Owner's existing data | server, `POST /v1/me/move-to-entry`, empty body | old pass (Authorization: Bearer) and a signed request in the same request -> rows of K move to E -> 200 `{ entry, moved: true }` | no valid pass, or K already moved: 200 `{ entry, moved: false }` (idempotent) |
| Old form beside the new | server | `/auth/v1` and passes stay mounted until the switch date, then removed with the library's server part config | — |

## 3. Data flow (target)

```
Device (any)                      signs every call with its library key
  -> /v1/keys/start | accept | admit | others | leave | me   (library wire, JS server part)
Existing child -> keys/recovery -> fresh sign-in checked only on the device -> keys/recover -> same E, child key becomes parent
               -> removed(each old parent) -> close its peer endpoint and remove its push registration
Browser Settings -> public auth config (client identifiers) -> BrowserDevice and its existing IndexedDB key
                 -> confirmed pasted code -> fresh local sign-in -> sealed reply copied to the phone -> signed role readback
Requester -> open QR request -> on-demand bound code generated on the device -> parent verifies proof -> person confirms -> sealed reply
  -> /v1/*  and  /pc/v1/*                               (signed request -> entry E)
  -> /pc/v1/registry PUT                                (signed request; server binds the pc device key to the keyhole)
  -> push token PUT                                     (signed request -> devices row under E, keyed by the keyhole key)
Parent device <-> new device                            QR + direct Wi-Fi (library, section 10/11), never our server
Browser (child) -> QR (its key, consent, id token) -> parent device -> /v1/keys/admit (signed by the parent) -> browser polls /v1/keys/me
Parent device <-> connector                             PC1PAIR scanned by the parent, then peer-channel 5.4 binding
Connector  -> /connector/v1, /pc/v1 with its connection token (bound to E)
Server keeps per E: keyholes (library store), connections, pairings, devices/push tokens, settings, peer-channel mirror, entries_seen.last_used_at
Server keeps nothing of: provider, subject, sign-in, purchase, paid state, request or answer content
```

## 4. States

| State | Entered by | Leaves by |
|---|---|---|
| no entry (device signed in, key in no entry) | any sign-in (the library never starts on sign-in); a removed keyhole | the first device: the person chooses 「この端末を親にする（はじめて使う）」 -> start -> active as the one parent; every other device: shows its QR, the parent reads it -> active as a child (contract 11.12) |
| active (E has keyholes) | start, accept | recovery changes the parent on the same E; keyholes removed one by one; entries joined -> the other E; last keyhole gone -> emptied |
| emptied / unused 90 days | event or sweep | rows and keyholes erased; final for E |
| old form (pass, K) | today's apps | the migration route moves K -> E; the old part is unmounted on the switch date |

Every refusal above has its way out in the same row; no guard waits for a person except the paid check, whose way out is the store.

## 5. Decisions taken here (mine), and what they cost

- **The AI side follows the server's keyholes.** A device that the server knows in entry E (library 1.48, a parent's signed add) is a device of E for delivery too; peer-channel registry device keys are accepted when uploaded by a signed request of a keyhole of E. The 6-digit check code of design 2.2 is withdrawn: the Owner pointed out (2026-11-24 14:4x JST, 「それは偶然俺の環境の場合だけですよね。」) that an AI generally reaches Approval Box through the server's MCP, so the server is in the request's path anyway; a check that only protects the case where the MCP runs on the user's own PC is not worth a step for every user. Every keyhole added still shows a notice on every device.
- **Only a parent approves an AI connection.** Same rule as keyholes; a Linux PC pairs its AI by scanning `PC1PAIR` with the phone.
- **Retention period 90 days** for an entry no device reaches, the same period as the existing unused-pairing expiry.
- **Screens follow contract 11.12 as a product guideline (1.50; the texts are Approval Box's, not a library API).** First sign-in screen, before Apple or Google: 「すでにほかの端末で使っている方は、同じアカウントでサインインしてから、次に出るQRコードを使用中の端末のカメラで読んでください。」. QR screen: 「親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。」 with 「この端末を親にする（はじめて使う）」 beside it, the only call of start. A refused add (signer_not_parent) tells the person to read the QR with the parent device. The other-devices section is inside 「接続」, not 設定 (the Owner, 2026-11-24).
- **Switch date**: when the Owner's own devices run the new builds and the migration route has moved his data. Then `/auth/v1` and passes are unmounted in one server release.

## 6. Limits (from the library, stated plainly)

- The server does not know who has paid; anyone can start an entry. AI requests to an unpaid entry are delivered, and the apps refuse to show them.
- A registered child with its original key can recover the same entry using contract 1.66. Approval Box keeps the decisions and AI connections under that entry. If no registered key survives, the new phone starts a new entry and connects its AIs again.
- A stolen only-parent cannot be cut off by our server; it is erased through Apple or Google, which is not the product's duty.
- A Mac cannot scan a QR; on an Apple account the iPhone or iPad scans.
- An Apple sign-in on Linux or Android needs https://login-billing.kitepon.dev/apple-return registered on Approval Box's own Services ID.

## 7. Tasks

| Part | Change | Task |
|---|---|---|
| server | vendor 0.21.1 tgz; keyhole storage in SQLite; signed request on `/v1`, `/pc/v1`; `/v1/keys/*`; events; edge limits; migration route; drop the paid gate; retention sweep; later unmount `/auth/v1` | switch t03 (Mint reviews before deploy) |
| peer-channel contract and connector | K -> E; a registry device key is accepted only from a keyhole of E (section 5); keyhole membership enforced at authenticate, not at `join` (as built); parent-only claim; `onPassEnded` replaced by the keyhole events; signed request on `/pc/v1` | switch t04 |
| Apple apps (Red Shoes) | 0.21.1 Swift part; start / add / sign-in on every device; signed request instead of the pass; `freeAccounts`; QR scan on iPhone/iPad; migration call once; register apple-return on the Services ID | switch t05 |
| Android and Linux apps (Indivilia) | 0.21.1 Kotlin / .NET parts; the same; Linux is a child (QR) | switch t06 |
| release | store builds, the Owner's devices on the new form, `freeAccounts` filled, old form unmounted, message to Mint | switch t07 |
