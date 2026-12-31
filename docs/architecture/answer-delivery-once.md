# One answer, one delivery (BellTeam carrier)

Status: audited 2026-12-31 (conditions included); server (schema 26) and BellTeam extension are live. The return of a given-up answer (`released`) passed its audit 2026-12-31 (conditions included). Contract addition for the server API and the registered client `bellteam`.

## Problem

An answer to a request filed from a BellTeam seat is delivered twice. BellTeam's extension relays it as a normal member message, and the connector daemon puts it in the asking conversation's channel, where a Claude Code hook emits it later. Neither side claims the answer. Example of 2026-12-31: answered 21:39:43 JST and relayed; the connector queued it in the same second and the Stop hook emitted it at 21:44:56. The second copy costs one more model turn.

## Rule

The server holds the owner of each delivery. BellTeam carries first, because it reaches a seat whose asking conversation has ended. The connector carries when BellTeam does not claim in time or reports a failure.

**Eligible for BellTeam:** the request has `source.requester_bot_id`, is not a setup test, is not `input_mode: "secret"`, and its route is not `callbridge` (the server delivers those itself). A request without any route is eligible.

A setup test stays with the connector: its confirmation code is only in the connector's text. Forks file without `requester_bot_id`, so their answers stay with the connector too. A server or account without BellTeam behaves as before.

**Handed:** the first time `GET /connector/v1/deliveries` returns an answer, the server stores that moment in the same transaction. From then on the answer is the connector's, until it releases it. Elapsed time alone never proves that the connector has it: the daemon may not be running.

**Claimable:** eligible, not handed, no live claim, no failure reported by BellTeam, and (`delivery` is `waiting`) or (`delivery` is `unknown` and `ai_seen_at` is empty). Age does not matter. A claim lives for 60 seconds.

**Released:** the connector reports `failed` with `released: true`: nobody received the answer and the connector will not wake anyone for it. The server marks the delivery `unknown` as for any failure and clears the hand-over, so BellTeam can claim the answer. `unknown` reports, and `failed` reports without `released`, keep the hand-over.

**Held:** `delivery` is `waiting`, claimable or claimed, the account has an active session of the registered client `bellteam`, and less than 60 seconds have passed since the answer or the claim. `GET /connector/v1/deliveries` leaves out held answers. A handed answer is never held again.

The 60 seconds are how long the connector stays silent. They cover the extension's 3-second tick and its stream retry of up to 30 seconds.

## Port

`POST /v1/decisions/{id}/carry`, session of the registered client `bellteam` only. The path must be in `CLIENT_ROUTES`; without it every claim gets 403 and duplicates stay.

| Body | 200 | 409 `conflict` |
|---|---|---|
| `{ "state": "claim" }` | The answer is BellTeam's for 60 seconds from now | `reason: "claimed"`: for an eligible request with no BellTeam failure, a live claim exists, or the connector was handed the answer and has not reported yet; ask again on the next tick. `reason: "not_available"`: every other case, send nothing |
| `{ "state": "delivered" }` | `delivery` becomes `delivered` if it is still `waiting`, or `unknown` after a release; repeating it changes nothing | `reason: "not_available"`: there was never a claim |
| `{ "state": "failed" }` | The hold ends and the connector is notified at once (`notifyConnection`). Without a route, `delivery` becomes `unknown`, so the app offers the resume text | `reason: "not_available"`: there was never a claim |

403 means the server has no such port: the extension relays as before. 404 means the request is gone: it sends nothing.

`POST /connector/v1/deliveries/{id}` takes an optional `released: true` with `state: "failed"`. A server without it ignores the field.

The connector (0.2.0-pc.20) sends it when it knows the answer was not emitted and it has no wake entry for the request: the channel was closed when sending, the send failed with a known result, or it withdrew the queued body. It does not send it when it wakes the Bot itself ([connector-routing.md](../connector-routing.md), "Waking a BellTeam seat"), or when it cannot find its delivery record. It still asks for deliveries at least every 60 seconds. The BellTeam extension does not change: it already claims on `decision.updated` and in its catch-up of unbooked answers up to 24 hours old.

## Answer delivery once: function

```mermaid
flowchart LR
  answer[Person answers] --> hold{Held for BellTeam?}
  hold -- no --> conn[Connector daemon delivers]
  hold -- yes --> claim[Extension claims]
  claim -- 200 --> send[BellTeam sends one member message]
  claim -- "409 claimed" --> claim
  claim -- "409 not_available" --> none[Extension sends nothing]
  send -- accepted --> done[delivery = delivered]
  send -- refused --> conn
  conn -- "failed, released" --> claim
  conn -- "failed, wakes the Bot itself" --> wake[Connector wake message]
  hold -- no claim in 60 s --> open{Who comes first?}
  open -- extension --> claim
  open -- connector --> conn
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
  daemon -- "delivered, unknown, failed (released)" --> srv
```

Owner of the state: the server. The hold is worked out from stored times when it is read; there is no timer. New stored facts: the time of the claim, whether a failure was reported, and when the connector was handed the answer.

## Answer delivery once: state

| State | Event | Next state |
|---|---|---|
| Held | claim | Claimed |
| Held | 60 s pass, or the last `bellteam` session ends | Open |
| Open (claimable, not held) | claim | Claimed |
| Open | the connector asks | Handed |
| Claimed | claim | Claimed (409 `claimed`) |
| Claimed | delivered | Delivered |
| Claimed | failed | Released by BellTeam; without a route: Unknown |
| Claimed | 60 s pass without a report | Open |
| Released by BellTeam | the connector asks | Handed |
| Handed (no BellTeam failure) | claim | unchanged (409 `claimed`) |
| Handed after Released by BellTeam | claim | unchanged (409 `not_available`) |
| Handed after Released by BellTeam | connector reports `failed` with `released` | Unknown |
| Released by BellTeam | claim | unchanged (409 `not_available`) |
| Released by BellTeam, Handed | failed from BellTeam | unchanged |
| Released by BellTeam, Handed, Returned, Returned (claimed), or Open after a lapsed claim | late delivered from the claimer | Delivered; the daemon withdraws a copy that was not emitted |
| Handed | connector reports `delivered` | Delivered |
| Handed (no BellTeam failure) | connector reports `failed` with `released` | Returned (`unknown`, not handed) |
| Handed | connector reports `unknown`, or `failed` without `released` | Unknown |
| Returned | claim, no AI read | Returned (claimed): `delivery` stays `unknown` |
| Returned | the AI reads the answer | Unknown: a claim gets 409 `not_available` |
| Returned (claimed) | claim | unchanged (409 `claimed`) |
| Returned (claimed) | delivered from BellTeam | Delivered |
| Returned (claimed) | failed from BellTeam | Unknown |
| Returned (claimed) | 60 s pass without a report | Returned |
| Handed | `bellteam` session ends or returns | Handed |
| Held, Open, Claimed, Released by BellTeam, Handed, Returned, Returned (claimed) | the AI fetches the answer | Fetched |
| Delivered, Fetched, Unknown | any report | unchanged |

Open is the state in which nobody has the answer yet. It ends when either side comes back: the extension can still claim it (its own limit is 24 hours), and the connector can still take it.

Restart: every state is stored on the server or worked out from stored times, so a restart of the server, the extension or the daemon continues from it. Held and Claimed end after 60 seconds.

## Retention

A `delivered` report from BellTeam does not count as "the AI has the answer" (`ai_seen_at` stays empty): it only proves that BellTeam's queue saved the message. The content stays until the AI reads it or the 7-day limit passes.

## Limits

- A given-up answer reaches nobody (the app shows the resume text) when: the connector is older than 0.2.0-pc.20; the result of the send is unknown; its delivery record is missing; BellTeam itself failed to send before; the answer is older than 24 hours when the extension returns; or the connector's own wake is refused, has an unknown result or reaches its limit.
- A remote seat that still has a requester record (written by an older connector and not rewritten since, or written while BellTeam had no forward port) is treated as one the connector wakes: it is not released.
- Between the hand-over and the connector's report the extension is told `claimed` and asks on every tick. A connector that stops in between keeps it asking until it reports or the answer is 24 hours old.
- A second copy is possible when BellTeam sent the message but could not store or report it: a stop between send and report, or an unknown send result that is reported as failed. The answer is not lost.
- BellTeam's queue can accept a message and still fail to hand it to the seat. The server then says delivered. The AI gets the answer with `get_decision` or `resume_decision`.
- When BellTeam does not carry, the answer reaches the conversation up to about two minutes later than before.
- A second conversation of the same Bot that files with the Bot's ID gets its answer in the Bot's main seat.
- A request that names the member but has no `requester_bot_id` is delivered by the connector only. If its conversation has ended, nobody wakes the AI, and the app shows the resume text.
- Requests kept on the device (peer-channel mode) are outside this change.

## Order of release

Server first: with an extension that does not claim, the connector delivers after 60 seconds, a duplicate as today. An extension that finds no `carry` port (403) relays as today.

## Acceptance

1. One answer to an idle seat, one to a seat in a running turn: one message each, no second copy at the next Stop hook.
2. Extension stopped: the connector delivers once.
3. Setup test and secret entry from a BellTeam seat work as before.

Tests before release:

- both sides down for more than 60 seconds and only BellTeam returns: one message
- no route: claim gets 200; `failed` gives `unknown`
- the reply to a claim is lost: one message after the claim lapses
- the `bellteam` session ends and returns after the connector was handed the answer: the queued copy is not withdrawn
- `delivered`, with and without attachments: `get_decision` still returns the content
