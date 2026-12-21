# Data Model — Timestamp Units Reference

This document records the unit of every timestamp column in `db/*.sql` and the
API response fields that expose them. Units were verified by reading the
inserting/updating code paths, not inferred from column names.

Units used below:

- **s** — Unix epoch seconds (integer)
- **ms** — Unix epoch milliseconds (integer)
- **ISO** — ISO-8601 string (e.g. `2024-01-01T00:00:00.000Z`)

## Timestamp columns by table

| Table | Column | Unit | Written by |
| --- | --- | --- | --- |
| `events` | `created_at` | ms | `src/services/eventService.ts` (`Date.now()`) |
| `profile_views` | `viewed_at` | ms | `src/controllers/profileController.ts` (`Date.now()`) |
| `contact_unlocks` | `unlocked_at` | s | `src/controllers/contactController.ts` (`Math.floor(Date.now() / 1000)`) |
| `webhook_dead_letters` | `created_at` | ISO | `src/services/webhookService.ts` (`new Date().toISOString()`) |
| `webhook_dead_letters` | `next_retry_at` | ms | `src/services/webhookService.ts` (`Date.now() + backoff`) |
| `idempotency` | `created_at` | ms | `src/middleware/idempotency.ts` (`Date.now()`) |
| `idempotency` | `expires_at` | ms | `src/middleware/idempotency.ts` (`Date.now() + TTL_MS`) |
| `player_history` | `recorded_at` | ISO | `src/controllers/playerHistoryController.ts` (`new Date().toISOString()`) |
| `saved_searches` | `last_run_at` | ms | `src/services/savedSearchService.ts` (`Date.now()`) |
| `api_keys` | `created_at` | ISO | `src/controllers/apiKeyController.ts` (`new Date().toISOString()`) |
| `api_keys` | `revoked_at` | ISO | `src/controllers/apiKeyController.ts` (`new Date().toISOString()`) |
| `subscriptions` | `created_at` | s | `src/controllers/subscriptionController.ts` (`Math.floor(Date.now() / 1000)`) |
| `subscriptions` | `expires_at` | s | `src/controllers/subscriptionController.ts` (`Math.floor(Date.now() / 1000)`) |
| `trial_offers` | `created_at` | ms | `src/controllers/trialOfferController.ts` (`Date.now()`) |
| `trial_offers` | `expires_at` | ms | `src/controllers/trialOfferController.ts` (`Date.now() + TTL_MS`) |
| `scout_notes` | `created_at` | ISO | `src/controllers/noteController.ts` (`new Date().toISOString()`) |
| `bookmarks` | `created_at` | ISO | `src/controllers/bookmarkController.ts` (`new Date().toISOString()`) |

> If a table/column is added or its writer changes, update this table in the
> same PR.

## API response fields exposing timestamps

| Endpoint / response field | Source column | Unit |
| --- | --- | --- |
| `GET /api/v1/players/:id/history` → `history[].recordedAt` | `player_history.recorded_at` | ISO |
| `GET /api/v1/players/:id` → `profileViews[].viewedAt` | `profile_views.viewed_at` | ms |
| `GET /api/v1/scouts/:wallet/contacts` → `contacts[].unlockedAt` | `contact_unlocks.unlocked_at` | s |
| `GET /api/v1/scouts/:wallet/subscription` → `createdAt`, `expiresAt` | `subscriptions.created_at`, `expires_at` | s |
| `GET /api/v1/scouts/:wallet/trial-offers` → `createdAt`, `expiresAt` | `trial_offers.created_at`, `expires_at` | ms |
| `GET /api/v1/scouts/:wallet/api-keys` → `createdAt`, `revokedAt` | `api_keys.created_at`, `revoked_at` | ISO |
| `GET /api/v1/scouts/:wallet/saved-searches` → `lastRunAt` | `saved_searches.last_run_at` | ms |
| `GET /api/v1/scouts/:wallet/webhooks/dead-letters` → `createdAt`, `nextRetryAt` | `webhook_dead_letters.created_at`, `next_retry_at` | ISO / ms |
| `GET /api/v1/scouts/:wallet/notes` → `createdAt` | `scout_notes.created_at` | ISO |
| `GET /api/v1/scouts/:wallet/bookmarks` → `createdAt` | `bookmarks.created_at` | ISO |
| `GET /api/v1/events` → `events[].createdAt` | `events.created_at` | ms |

## Known inconsistencies

- **Mixed seconds vs milliseconds across tables.** `contact_unlocks.unlocked_at`
  and `subscriptions.*` use Unix **seconds**, while `events.created_at`,
  `profile_views.viewed_at`, `trial_offers.*`, `saved_searches.last_run_at`,
  and `idempotency.*` use **milliseconds**. Comparing values across these tables
  without normalising units has caused off-by-1000 bugs. Tracked in #1999
  follow-up (unit normalisation) — see the issue tracker for the open ticket.
- **Mixed ISO strings vs numeric epochs.** `webhook_dead_letters.created_at`,
  `player_history.recorded_at`, `api_keys.*`, `scout_notes.created_at`, and
  `bookmarks.created_at` store **ISO-8601 strings**, while the rest store
  numeric epochs. API consumers must not assume a single representation.
- **`webhook_dead_letters` mixes units within one row.** `created_at` is ISO
  while `next_retry_at` is milliseconds; retry scheduling must parse
  `created_at` before comparing. Tracked alongside the webhook retry work.

When fixing any of the above, update this document and link the tracking issue
in the same PR.
