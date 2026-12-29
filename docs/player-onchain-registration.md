# Player ID Mapping

The API keeps its cuid2 `player_id` as the stable public identifier. The register contract assigns a separate sequential `u64`; `players.on_chain_player_id` stores that value as decimal text. A null chain ID means the wallet has not completed contract registration.

`POST /api/players/register` creates the API profile immediately and returns `registrationStatus: "pending"` with the register contract ID, method, and arguments. The player wallet must authorize and submit that call. Once the indexer observes the `player_rg` event, it maps the wallet and sequential ID onto the existing API row. API endpoints that call player-aware contracts resolve the cuid2 through this mapping; transactions requiring an on-chain ID remain unavailable until registration is confirmed.

## Existing Rows

Migration 030 backfills rows only from unambiguous stored registration events. To check older rows against current register-contract state (including legacy wallet entries), deploy the register contract version exposing `get_player_id`, then run:

```sh
npx ts-node --project tsconfig.scripts.json scripts/backfill-player-on-chain-ids.ts
```

The script checks each unmapped wallet and persists only confirmed contract results. Rows without an on-chain registration remain pending; no IDs are inferred from CUIDs, timestamps, or row order.

## Player Token Indexing

The `player_token` contract emits three event types that the indexer treats as first-class:

| Contract topic | Indexed event type      | Meaning                                                                              |
| -------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| `tok_iss`      | `token_issued`          | A player token was issued; carries `player_id`, `total_supply`, and `issued_ledger`. |
| `tok_buy`      | `token_bought`          | A wallet bought tokens; carries `player_id`, `buyer`, and `amount`.                  |
| `fee_dist`     | `token_fee_distributed` | Trading fees were distributed; carries `player_id`, `holder`, and `amount`.          |

All three are listed in `CONTRACT_EVENT_TYPES` (`src/types/index.ts`), so `isKnownEventType` accepts them and they are no longer parked in `indexer_unprocessed_events` as `unknown_type`. They are also present in the SSE and webhook event catalogues. The decoder in `src/services/indexer/decode.ts` extracts the tuple fields from the event topics and data positions emitted by `contracts/player_token/src/lib.rs`; fixture tests cover each event shape.

### Projection Tables

Token events are applied idempotently inside the same transaction that records the event, writing to:

- `player_token_supply (player_id, total_supply, issued_ledger)` — the latest on-chain supply per player.
- `player_token_holdings (player_id, holder, balance)` — per-holder balances derived from issue, buy, and fee-distribution events.
- `player_token_payouts (...)` — fee distribution payouts recorded for audit and reporting.

Because every write is keyed by the event's ledger/transaction identity, replaying the same event is a no-op and projections converge to the same state regardless of how many times events are applied.

### Token Read APIs

`GET /api/players/:playerId/tokens` and related token read endpoints serve supply and holder data from the projection tables rather than reading the contract on every request. A feature flag keeps a fallback path that reads `get_balance` / supply directly from the contract, which is useful for verifying that projections match chain state. When the flag is enabled, responses include the contract-read values alongside the projected values so discrepancies can be spotted.

### Rebuild From Events

Holdings and supply are fully recomputable from the indexed event log. The indexer exposes a rebuild function that clears the token projection tables for a player (or globally) and re-applies every `token_issued`, `token_bought`, and `token_fee_distributed` event in ledger order. This is used by the reindex flow and after any reorg/rollback so that projections always reflect the canonical chain.

To rebuild after a reorg or to verify projections:

1. Run the reindex/rebuild routine, which replays token events from the event store in order.
2. Confirm the rebuilt `player_token_supply` and `player_token_holdings` match the contract's `get_balance` and supply reads (the fallback flag can be used for this comparison).

### Replaying Parked Token Events

Before token events were recognised, they were stored in `indexer_unprocessed_events` with reason `unknown_type`. After deploying this change, use the existing replay endpoint to re-apply those parked events:

```sh
curl -X POST "$API_BASE_URL/api/indexer/replay" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"unknown_type"}'
```

Replayed token events are decoded, applied to the projection tables, and removed from the unprocessed queue. Because application is idempotent, replaying events that were already applied is safe.
