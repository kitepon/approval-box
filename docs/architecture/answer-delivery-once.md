# One answer, one delivery (BellTeam carrier)

Status: design, not built. Contract addition for the server API and the registered client `bellteam`.

## Problem

An answer to a request filed from a BellTeam seat is delivered twice. BellTeam's extension relays it as a normal member message, and the connector daemon puts it in the asking conversation's channel, where a Claude Code hook emits it later. Neither side claims the answer. Example of 2026-12-31: answered 21:39:43 JST and relayed; the connector queued it in the same second and the Stop hook emitted it at 21:44:56. The second copy costs one more model turn.

## Rule

The server holds the owner of each delivery. BellTeam carries first, because it reaches a seat whose asking conversation has ended. The connector carries when BellTeam does not claim in time or reports a failure.

An answer is **held for BellTeam** when all of these are true:

- the request has `source.requester_bot_id`, a connector route, is not a setup test and is not `input_mode: "secret"`
- the account has an active session of the registered client `bellteam`
- `delivery` is `waiting` and less than 60 seconds have passed since the answer, or since a claim

A setup test stays with the connector: its confirmation code is only in the connector's text. Forks file without `requester_bot_id`, so their answers stay with the connector too. A server or account without BellTeam behaves as before.

## Port

`POST /v1/decisions/{id}/carry`, session of the registered client `bellteam` only (others: 403 `forbidden`).

| Body | Success | Otherwise |
|---|---|---|
| `{ "state": "claim" }` | 200. The answer is held for 60 seconds from now | 409 `conflict`: not held (never eligible, time passed, already claimed, fetched or delivered). BellTeam sends nothing |
| `{ "state": "delivered" }` | 200. `delivery` becomes `delivered` if it is still `waiting`; repeating it changes nothing | 409 when there was no claim |
| `{ "state": "failed" }` | 200. The hold ends at once and the connector gets the answer | 409 when there was no claim |

`GET /connector/v1/deliveries` leaves out held answers. The connector's code does not change: it already asks again at least every 60 seconds, and its wake message starts only from a delivery it was given.

## Answer delivery once: function

```mermaid
flowchart LR
  answer[Person answers] --> hold{Held for BellTeam?}
  hold -- no --> conn[Connector daemon delivers]
  hold -- yes --> claim[Extension claims]
  claim -- 200 --> send[BellTeam sends one member message]
  claim -- 409 --> none[Extension sends nothing]
  send -- accepted --> done[delivery = delivered]
  send -- refused --> conn
  hold -- no claim in 60 s --> conn
```

## Answer delivery once: data flow

```mermaid
flowchart LR
  app[App or Web] -- answer --> srv[(Server: decisions)]
  srv -- decision.updated --> ext[BellTeam extension]
  ext -- "carry: claim, delivered, failed" --> srv
  ext -- message --> seat[Asking Bot's seat]
  srv -- "deliveries without held answers" --> daemon[Connector daemon]
  daemon -- channel, hook --> conv[Asking conversation]
  daemon -- "delivered, unknown, failed" --> srv
```

Owner of the state: the server. The hold is worked out from stored times when it is read; there is no timer. New stored fact: the time of the claim, and whether the hold was ended.

## Answer delivery once: state

| State | Event | Next state |
|---|---|---|
| Held | claim | Claimed |
| Held | 60 s pass, or the last `bellteam` session ends | Connector |
| Held | AI fetches the answer | Fetched |
| Claimed | delivered | Delivered |
| Claimed | failed | Connector |
| Claimed | 60 s pass without a report | Connector |
| Claimed | AI fetches the answer | Fetched |
| Connector | claim | Connector (409) |
| Connector | late `delivered` from the claimer | Delivered; the daemon withdraws a copy that was not emitted |
| Connector | connector reports | Delivered or Unknown, as today |
| Delivered, Fetched, Unknown | any carry report | unchanged |

Restart: every state is stored on the server, so a restart of the server, the extension or the daemon continues from it. No state waits without an end: Held and Claimed both end after 60 seconds.

## Retention

A `delivered` report from BellTeam counts as "the AI has the answer" only when the answer has no attachments. BellTeam's message names attachments but does not carry them, so their content must stay until the AI reads it or the normal limit passes.

## Limits

- If BellTeam sends the message and stops before its report is stored, the connector delivers a second copy after 60 seconds. The answer is not lost.
- When BellTeam does not carry, the answer reaches the conversation up to about two minutes later than today.
- A second conversation of the same Bot that files with the Bot's ID gets its answer in the Bot's main seat.
- Requests kept on the device (peer-channel mode) are outside this change.

## Order of release

Server first: with an extension that does not claim, the connector delivers after 60 seconds, a duplicate as today. An extension that finds no `carry` port (403 or 404) relays as today.

## Acceptance

1. One answer to an idle seat, one to a seat in a running turn: one message each, no second copy at the next Stop hook.
2. Extension stopped: the connector delivers once.
3. Setup test and secret entry from a BellTeam seat work as before.
