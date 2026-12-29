# Server-Sent Events (SSE) Event Stream

The backend pushes newly indexed contract events to authenticated clients over a
long-lived **Server-Sent Events** connection at `GET /api/events/stream`. This is
how frontends and integrations learn about `player_registered`,
`milestone_approved`, `scout_subscribed`, `subscription_cancelled`, and the
other platform events in real time without polling.

The stream is backed by `EventBroadcaster` in `src/services/eventBroadcaster.ts`
and the route handler in `src/routes/events.ts`.

## Endpoint

| Method | Path                 | Auth       | Content-Type        |
| ------ | -------------------- | ---------- | ------------------- |
| `GET`  | `/api/events/stream` | Bearer JWT | `text/event-stream` |

The stream is also mounted under the versioned prefixes:

- `/api/v1/events/stream`
- `/api/v2/events/stream`

All three paths behave identically (the v2 mount is currently the same handler
set as v1; this note will be updated once v1/v2 path mounting is made
consistent).

## Authentication

The stream uses the same `requireAuth` middleware as every other protected
route: send a `Bearer` JWT in the `Authorization` header (an `X-API-Key` header
is also accepted).

> **Browser caveat:** the native `EventSource` API cannot set request headers,
> so it cannot send a `Bearer` token directly. Use a headers-capable SSE client
> (e.g. the `eventsource` npm package, or an HTTP client that streams the
> response body) so you can attach the `Authorization` header. See the examples
> below.

Response codes:

| Status | Meaning                                                                                                                          |
| ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `200`  | Stream opened; frames start arriving                                                                                             |
| `400`  | Invalid `eventType` filter (`{ success: false, error, code: "VALIDATION_ERROR", validEventTypes }`)                              |
| `401`  | Missing or invalid token (`{ success: false, error }`)                                                                           |
| `403`  | Wallet is blocklisted — stream access revoked (`code: WALLET_BLOCKLISTED`)                                                       |
| `429`  | Per-wallet stream limit reached (`SSE_MAX_CONNECTIONS_PER_WALLET`)                                                               |
| `503`  | Process-wide stream limit reached (`SSE_MAX_CONNECTIONS`) — `code: SSE_CAPACITY`; retry after the `Retry-After` header (seconds) |

## Connecting

```js
// Node.js — headers-capable SSE client
const EventSource = require('eventsource');

const es = new EventSource('https://api.scoutoff.example/api/events/stream', {
  headers: { Authorization: `Bearer ${jwt}` },
});

es.addEventListener('connected', (e) => {
  console.log('stream open for wallet:', JSON.parse(e.data).wallet);
});

es.addEventListener('milestone_approved', (e) => {
  console.log('milestone approved:', e.data);
});

es.onerror = (err) => {
  console.error('stream error (will reconnect per EventSource spec):', err);
};
```

Browser `EventSource` example (only works if the token can be supplied by the
environment, e.g. via a service worker or a short-lived session cookie):

```js
const es = new EventSource('/api/events/stream');
es.onopen = () => console.log('stream open');
es.onmessage = (e) => console.log('event:', e.data);
```

On connect the server immediately sends a `retry:` frame (with small random jitter
to avoid reconnect storms) alongside the `connected` event so the client knows
the stream is live:

```
retry: 5234

event: connected
data: {"wallet":"GABCDEF..."}

```

## Filtering

All query parameters are optional and combinable. **Wallet-relevance filtering
is always applied** (see below); the query parameters only narrow the stream
further on top of it.

| Parameter   | Type   | Behaviour                                                                                                                                                                                                                        |
| ----------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eventType` | string | Subscribe to one or more event types as a comma-separated list, e.g. `?eventType=milestone_approved,contact_unlocked`. Omitted = receive all event types that pass the relevance filter. Unknown values are rejected with `400`. |
| `playerId`  | string | Only deliver events whose payload contains this player identifier. Omitted = no additional player-level narrowing.                                                                                                               |

Examples:

```text
# Only my milestone approvals
GET /api/events/stream?eventType=milestone_approved

# Multiple types (comma-separated)
GET /api/events/stream?eventType=milestone_approved,contact_unlocked

# Only events about one player (any type)
GET /api/events/stream?playerId=player-001

# Both
GET /api/events/stream?eventType=contact_unlocked&playerId=player-001
```

Filterable `eventType` values (validated against this exact list):

- `player_registered`
- `milestone_submitted`
- `milestone_approved`
- `scout_subscribed`
- `subscription_cancelled`
- `contact_unlocked`
- `trial_offer_logged`
- `fees_withdrawn`
- `tier_price_updated`
- `token_issued`
- `token_bought`
- `token_fee_distributed`
- `contract_paused`
- `contract_unpaused`

> **Note:** the stream can also carry `player_deactivated`, `player_reactivated`,
> `trial_offer_accepted`, and `trial_offer_rejected` frames (they pass the
> relevance filter), but those types are **not** currently accepted as
> `eventType` filter values — requesting one returns `400` with the list of
> valid types in `validEventTypes`.

### Contract pause / unpause events

When a contract emits its on-chain `pause` event (`emit_paused(env, paused)`),
the indexer decodes the boolean and broadcasts a platform event:

| Event type          | When                                            | Payload                                                                                            |
| ------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `contract_paused`   | `pause(true)` observed on-chain (or via admin)  | `{ "contract_id": "<contract id>", "paused": true, "ledger": <n>, "source": "chain" \| "admin" }`  |
| `contract_unpaused` | `pause(false)` observed on-chain (or via admin) | `{ "contract_id": "<contract id>", "paused": false, "ledger": <n>, "source": "chain" \| "admin" }` |

These events are **broadcast to every authenticated stream** (they are not
wallet-scoped, since a paused contract affects all clients) and are also
delivered to registered webhooks. They are emitted both when the pause is
detected from chain events and when the admin pause/unpause endpoint updates
the cached state optimistically; the on-chain event confirms the change.

While a contract is paused, write endpoints targeting it fail fast with
`503` and `code: CONTRACT_PAUSED` (see
[docs/contract-errors.md](contract-errors.md#contract_paused-503)); reads keep
working. Clients can use these events to disable write UI and show a banner
until the matching `contract_unpaused` arrives.

### `subscription_cancelled`

Emitted by `cancel_subscription` in `contracts/subscription/src/lib.rs` with the
on-chain topic `("sub_cancelled", scout)` and data `(tier,)`. The indexer
normalises it to the canonical event type `subscription_cancelled`; the legacy
alias `sub_cancelled` is accepted by the decoder's `typeAliases` and is
reported as `subscription_cancelled` in SSE frames, webhook deliveries and the
event catalogue.

Decoded payload:

```json
{
  "scout": "GABCDEF...",
  "tier": 2
}
```

Applying the event sets the scout's latest subscription `expires_at` to the
event's ledger close time, marks the subscription `cancelled` (recording
`cancelled_at`), and invalidates any cached subscription status, so
`GET /api/scouts/:wallet/subscription` immediately reports `active: false`
instead of waiting for the original expiry.

### Player token events

The `player_token` contract emits three event types, which the indexer decodes
and stores as canonical events:

| Event type              | Contract event | Payload fields                                                   |
| ----------------------- | -------------- | ---------------------------------------------------------------- |
| `token_issued`          | `tok_iss`      | `player_id`, `total_supply`, `issued_ledger` (optional)          |
| `token_bought`          | `tok_buy`      | `player_id`, `buyer`, `amount`, `total_supply` (optional)        |
| `token_fee_distributed` | `fee_dist`     | `player_id`, `recipient`, `amount`, `kind` (optional fee bucket) |

All three are delivered to the wallet when `payload.player_id`, `payload.buyer`,
`payload.recipient`, or `payload.wallet` matches the authenticated wallet.

### Invalid `eventType`

If any requested value is not in the valid list above, the request is rejected
with `400` **before** the stream opens:

```json
{
  "success": false,
  "error": "Unknown eventType: 'milestone_aproved'",
  "code": "VALIDATION_ERROR",
  "validEventTypes": [
    "player_registered",
    "milestone_submitted",
    "milestone_approved",
    "scout_subscribed",
    "subscription_cancelled",
    "contact_unlocked",
    "trial_offer_logged",
    "fees_withdrawn",
    "tier_price_updated",
    "token_issued",
    "token_bought",
    "token_fee_distributed",
    "contract_paused",
    "contract_unpaused"
  ]
}
```

## Frame format

Every event is a standard SSE frame:

```
event: <event_type>
data: {"type":"<event_type>","schemaVersion":"1.0","payload":{...}}

```

Concretely:

```
event: milestone_approved
data: {"type":"milestone_approved","schemaVersion":"1.0","payload":{"player_id":"player-001","wallet":"GABCDEF...","scout":"G123456..."}}

```

`schemaVersion` identifies the version of the published JSON Schema that
describes the `payload` object for that `eventType` (see
[Payload schemas and versioning](#payload-schemas-and-versioning) below). It is
present on all indexed contract event frames; the control frames listed in the
next table (`connected`, `session_ended`) are not versioned payloads.

### `tier_price_updated`

Emitted by the subscription contract whenever the `FEE_MANAGER` role changes a
tier's price or active flag via `set_tier_price` / `set_tier_active`. Backends
and indexers use it to invalidate cached tier tables (see
`GET /api/subscriptions/tiers`).

```
event: tier_price_updated
data: {"type":"tier_price_updated","payload":{"tier":2,"price_per_day":"1500000","active":true,"caller":"GFEEMANAGER..."}}

```

| Field           | Type    | Description                                                        |
| --------------- | ------- | ------------------------------------------------------------------ |
| `tier`          | number  | Tier identifier (u32) whose price/active flag changed              |
| `price_per_day` | string  | New price in stroops per day (i128 serialized as a decimal string) |
| `active`        | boolean | Whether the tier is currently purchasable                          |
| `caller`        | string  | Address of the `FEE_MANAGER` that submitted the update             |

Other frames you may see:

| Frame type      | When                                                                | Payload                                                         |
| --------------- | ------------------------------------------------------------------- | --------------------------------------------------------------- |
| `retry:`        | Once, immediately on connect                                        | Integer milliseconds (e.g. `5234`); sets client reconnect delay |
| `connected`     | Once, immediately after the stream opens                            | `{ "wallet": "<your wallet>" }`                                 |
| `session_ended` | The stream is being closed (see live auth below)                    | `{ "reason": "<reason>" }`                                      |
| `: ping`        | Keep-alive comment every `SSE_KEEPALIVE_INTERVAL_MS` (default 15 s) | — (comment only, ignored by EventSource)                        |

### `session_ended` reasons

When the server terminates a stream, it sends a final `session_ended` event with a machine-readable reason:

| Reason                 | HTTP status | Trigger                                                              |
| ---------------------- | ----------- | -------------------------------------------------------------------- |
| `token_revoked`        | —           | JWT was revoked (logout or admin revocation) while stream was open   |
| `wallet_blocklisted`   | —           | Wallet was blocklisted while stream was open                         |
| `token_expired`        | —           | JWT expiry was reached while stream was open                         |
| `api_key_revoked`      | —           | API key was revoked or rotated while stream was open                 |
| `api_key_expired`      | —           | API key's `expires_at` timestamp was reached while stream was open   |
| `max_session_exceeded` | —           | Stream exceeded `SSE_MAX_SESSION_MS` (default 24 hours) lifetime cap |
| `server_shutdown`      | —           | Server is shutting down and draining all connections                 |

Clients should treat any `session_ended` event as terminal and not attempt to
reconnect with the same credentials. Reconnection should use fresh authentication
(verified JWT or a new API key) and, if applicable, fetch any missed events from
the REST API.

The `data` field is JSON; parse it with `JSON.parse(e.data)`.

## Payload schemas and versioning

Every event type that can be delivered over the stream has a published
[JSON Schema (2020-12)](https://json-schema.org/draft/2020-12) describing its
`payload` object. The schemas are served by the API at:

```
GET /api/events/schemas
```

The response maps each `eventType` to its schema document, and the same
documents are referenced from the OpenAPI specification. Each schema file lives
at `schemas/events/<eventType>.v1.json` in the repository, and generated
TypeScript types for receivers are published in `clients/typescript`.

| Event type             | Schema                                        |
| ---------------------- | --------------------------------------------- |
| `player_registered`    | `schemas/events/player_registered.v1.json`    |
| `milestone_submitted`  | `schemas/events/milestone_submitted.v1.json`  |
| `milestone_approved`   | `schemas/events/milestone_approved.v1.json`   |
| `scout_subscribed`     | `schemas/events/scout_subscribed.v1.json`     |
| `contact_unlocked`     | `schemas/events/contact_unlocked.v1.json`     |
| `trial_offer_logged`   | `schemas/events/trial_offer_logged.v1.json`   |
| `trial_offer_accepted` | `schemas/events/trial_offer_accepted.v1.json` |
| `trial_offer_rejected` | `schemas/events/trial_offer_rejected.v1.json` |
| `fees_withdrawn`       | `schemas/events/fees_withdrawn.v1.json`       |
| `player_deactivated`   | `schemas/events/player_deactivated.v1.json`   |
| `player_reactivated`   | `schemas/events/player_reactivated.v1.json`   |

### Versioning policy

The versioning policy is identical to the one used for webhook deliveries (see
[docs/webhooks.md § Payload schemas and versioning](webhooks.md#payload-schemas-and-versioning)):

- **Additive changes are non-breaking** and stay within the current version:
  adding a new optional field, relaxing a constraint, or adding a new event
  type. Receivers must ignore unknown fields.
- **Breaking changes require a new version**: removing or renaming a field,
  changing a field's type, making an optional field required, or changing the
  meaning of an existing field. A new schema file
  (`<eventType>.v2.json`) is published and the frame's `schemaVersion` is
  bumped accordingly.
- **Both versions are served during a deprecation window** so receivers can
  migrate; the old schema is only removed after the deprecation period.
- CI enforces this: modifying a published schema without bumping its version
  fails the build (the schema is compared against the base branch).

## Wallet-relevance rules

Every event is checked against the authenticated wallet before delivery — this
is the tenant-isolation boundary and **cannot be disabled or overridden with
query parameters**. The rules (from `isEventRelevantToWallet` in
`src/services/eventBroadcaster.ts`) are:

| Event type               | Delivered to the wallet when…                                                       |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `milestone_approved`     | `payload.player_id`, `payload.wallet`, or `payload.scout` matches                   |
| `scout_subscribed`       | `payload.scout` or `payload.wallet` matches                                         |
| `subscription_cancelled` | `payload.scout` or `payload.wallet` matches (delivered to the scout's wallet only)  |
| `contact_unlocked`       | `payload.scout` or `payload.wallet` matches                                         |
| `trial_offer_logged`     | `payload.scout` matches (scout) or `payload.player_id` matches (player)             |
| `trial_offer_accepted`   | `payload.scout` matches (scout who offered) or `payload.player_id` matches (player) |
| `trial_offer_rejected`   | `payload.scout` matches (scout who offered) or `payload.player_id` matches (player) |
| `player_registered`      | `payload.wallet` or `payload.player_id` matches                                     |
| `milestone_submitted`    | `payload.player_id` matches (player) or `payload.validator` matches (validator)     |
| `fees_withdrawn`         | `payload.admin` or `payload.wallet` matches (admin)                                 |
| `player_deactivated`     | `payload.player_id`, `payload.wallet`, or `payload.scout_wallet` matches            |
| `player_reactivated`     | `payload.player_id` or `payload.wallet` matches                                     |
| `contract_paused`        | Always delivered (contract-wide state change, not wallet-scoped)                    |
| `contract_unpaused`      | Always delivered (contract-wide state change, not wallet-scoped)                    |
| `token_issued`           | `payload.player_id` or `payload.wallet` matches                                     |
| `token_bought`           | `payload.player_id`, `payload.buyer`, or `payload.wallet` matches                   |
| `token_fee_distributed`  | `payload.player_id`, `payload.recipient`, or `payload.wallet` matches               |

In practice most clients only need `milestone_approved`, `scout_subscribed`,
`subscription_cancelled`, and `contact_unlocked`, but all event types are
handled so the stream is self-documenting and future-proof.

## Webhook catalogue

Webhook subscribers receive the same canonical event types as the SSE stream.
`subscription_cancelled` is included in the webhook event enum, so subscribers
can register for it directly; deliveries carry the decoded payload
(`{ "scout": "...", "tier": <n> }`) and the ledger close time used to expire the
subscription.

## Replaying parked `sub_cancelled` events

Before `sub_cancelled` was recognised, the indexer parked those rows as
`unknown_type` in the unprocessed-events table, so cancellations were never
applied and the affected subscriptions kept showing as active. After deploying
the decoder change, replay each parked row:

```text
POST /api/admin/indexer/unprocessed/:id/retry
Authorization: Bearer <admin JWT>
```

The retry re-runs the decoder (the `sub_cancelled` alias resolves to
`subscription_cancelled`), applies the cancellation to the subscription
projection, invalidates the cached status, and dispatches the event to SSE and
webhook subscribers. A successful retry returns `200`; the row is removed from
the unprocessed queue. Rows that fail validation (e.g. malformed XDR) remain
parked and can be inspected via the unprocessed-events listing.

### `fees_withdrawn` payload

`withdraw_fees` in `contracts/subscription/src/lib.rs` publishes the
`fees_withdrawn` event with a two-element tuple as its data: `(admin, amount)`.
The indexer decodes that tuple into a map-shaped payload before it is stored,
broadcast over SSE, or delivered to webhooks:

```json
{
  "admin": "GADMIN...",
  "amount": "1000000"
}
```

| Field    | Type   | Description                                                                 |
| -------- | ------ | --------------------------------------------------------------------------- |
| `admin`  | string | Stellar address of the admin that invoked `withdraw_fees` (tuple element 0) |
| `amount` | string | Withdrawn fee amount as a decimal string (tuple element 1, i128)            |

`amount` is stringified because i128 values exceed the safe integer range of
JSON numbers; parse it with a big-integer library (or `BigInt`) on the client.

#### Reconciliation with `fee_withdrawals`

When the indexer applies a `fees_withdrawn` event it reconciles it against the
`fee_withdrawals` table (`src/db/repositories/feeWithdrawals.ts`):

- If a **pending** row exists for the event's transaction hash (created by the
  admin withdrawal endpoint), that row is marked **confirmed**.
- If **no row exists** — i.e. the withdrawal was performed directly on-chain,
  outside this backend — a new row is inserted and flagged **`external`**.

This keeps the on-chain record and the backend withdrawal ledger in sync, and
ensures externally initiated withdrawals are still visible to operators.

#### Replaying existing events after deploy

Events indexed before this decoder case existed were stored with an empty
payload (`{}`), so their `admin` and `amount` are missing and no reconciliation
occurred. After deploying, re-apply the existing `fees_withdrawn` events:

1. Re-run the indexer over the affected ledger range (or trigger the reindex
   job for the `fees_withdrawn` event type) so the stored payloads are
   re-decoded.
2. Confirm that previously pending `fee_withdrawals` rows are now `confirmed`
   and that any on-chain-only withdrawals appear as `external` rows.
3. Re-broadcast or re-deliver the replayed events if downstream consumers
   (webhooks, SSE clients) need the corrected payloads.

### How filters interact with relevance

The two filter layers compose with **AND** semantics:

1. `isEventRelevantToWallet` — wallet isolation, always enforced.
2. `isEventMatchingFilter` — the optional `eventType`
3. `isEventMatchingFilter` — the optional `eventType` / `playerId` narrowing.

A `playerId` filter matches if any payload field that carries a player identity
(`player_id`, `wallet`, `scout`, `recipient`, `validator`, `buyer`) equals the
value. With no filter at all, the client receives every event that passes the
relevance check (wildcard behaviour).

## Keep-alive and compression

- **Keep-alive:** a `: ping` comment frame is written every
  `SSE_KEEPALIVE_INTERVAL_MS` (default `15000` ms) so proxies and load balancers
  don't time out idle connections. The comment is ignored by `EventSource`.
- **Compression:** gzip/br compression is **disabled** for the SSE paths
  (`/api/events/stream`, `/api/v1/events/stream`, `/api/v2/events/stream`) —
  SSE responses are written incrementally and compression would buffer them.
- **Connection limits:** `SSE_MAX_CONNECTIONS_PER_WALLET` caps concurrent
  streams per wallet (default `5`; `0` = unlimited, exceeded limit returns
  `429`). `SSE_MAX_CONNECTIONS` caps total process-wide streams (default `0` =
  unlimited, exceeded limit returns `503`).

## Reconnection and replay behaviour (known limitations)

- **Reconnection delay (`retry:` hint):** On connect, the server sends a `retry: <ms>`
  hint (configured by `SSE_RETRY_MS`, default `5000` ms, plus up to 20% random jitter per
  connection). Standard SSE clients (including `EventSource`) honour this hint to avoid
  synchronized reconnect storms across clients.
- There is **no `id:` field in event frames and no `Last-Event-ID` replay**.
  If the connection drops, the server does not buffer missed events and cannot
  resume the stream from a client-supplied offset.
- When a client reconnects it simply opens a **fresh stream from "now"** —
  events indexed while the client was disconnected are not replayed.
- Therefore a reconnecting client must rebuild any state it might have missed
  from the REST API (e.g. `GET /api/players/:playerId/milestones`,
  `GET /api/players/:playerId/tokens`, `GET /api/admin/events`, or the webhook
  archive) rather than relying on the stream for backfill.

## Live authorization enforcement

Once a stream is open, authorization is re-checked continuously (issue #1019):

- If the JWT is revoked (`POST /auth/logout` or admin token revocation), the
  server sends a terminal `session_ended` frame with reason `token_revoked` and
  closes the connection.
- If the wallet is blocklisted, the same happens with reason
  `wallet_blocklisted`.
- When the access JWT expires, the stream emits `session_ended` with reason
  `token_expired` and closes. Clients must reconnect with a fresh token.
- Detection is immediate for revocations/blocklists processed in the same
  process, and within `SSE_AUTH_SWEEP_INTERVAL_MS` (default 30 s) for changes
  persisted by another backend instance. A blocklisted wallet also cannot open
  a new connection (403).

See [docs/auth.md § SSE live revocation & wallet blocklisting](auth.md#sse-live-revocation--wallet-blocklisting-1019)
for the full model.

## Related configuration

| Variable                         | Default | Description                                           |
| -------------------------------- | ------- | ----------------------------------------------------- |
| `SSE_RETRY_MS`                   | `5000`  | Base reconnect delay hint sent in `retry:` frame (ms) |
| `SSE_KEEPALIVE_INTERVAL_MS`      | `15000` | Interval between keep-alive `: ping` comments (ms)    |
| `SSE_MAX_CONNECTIONS_PER_WALLET` | `5`     | Max concurrent streams per wallet; `0` = unlimited    |
| `SSE_MAX_CONNECTIONS`            | `0`     | Max concurrent streams; `0` = unlimited               |
| `SSE_AUTH_SWEEP_INTERVAL_MS`     | `30000` | Cross-process auth sweep interval (ms)                |

## Troubleshooting

| Symptom                                 | Likely cause / check                                                                                                          |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `401` on connect                        | Missing/expired `Authorization: Bearer` header                                                                                |
| `403` on connect                        | Wallet is blocklisted                                                                                                         |
| `503` on connect                        | `SSE_MAX_CONNECTIONS` reached — raise it or check for leaked connections                                                      |
| Stream opens but no events arrive       | Filter too narrow, or the events simply aren't relevant to your wallet                                                        |
| Events missed after a reconnect         | Expected — there is no `Last-Event-ID` replay; re-fetch state from REST                                                       |
| Keep-alives stop and connection dies    | Proxy buffering — ensure `X-Accel-Buffering: no` is honoured (set by the backend)                                             |
| Payload fails validation against schema | Check the frame's `schemaVersion` and fetch the matching schema from `GET /api/events/schemas`                                |
| Token balances look stale               | Token events may still be parked in `indexer_unprocessed_events`; replay them (see [docs/player-tokens.md](player-tokens.md)) |
