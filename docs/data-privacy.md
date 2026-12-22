# Data Privacy — Erasure and Anonymization

This document explains which player data the ScoutOff backend can erase on
request and which data is permanently retained due to on-chain immutability.

---

## Erasable Data (Off-Chain)

The backend controls the following off-chain stores and can scrub identifying
information when a player invokes `POST /api/players/:playerId/anonymize`:

| Store                                          | PII fields                                                           | Action                                                                   | Legal basis                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `players`                                      | wallet, position, region, metadata_uri                               | Nullify / placeholder wallet; deactivate                                 | GDPR Art. 17 — erasure                                         |
| `player_profile_history`                       | metadata_uri, tx_hash                                                | Delete all rows for player                                               | Erasure                                                        |
| `pending_milestones`                           | evidence_uri, validator_wallet                                       | Delete rows                                                              | Erasure                                                        |
| `profile_views`                                | scout→player linkage                                                 | Delete rows                                                              | Erasure (behavioral)                                           |
| `contact_unlocks`                              | player reference                                                     | Delete rows                                                              | Erasure                                                        |
| `trial_offers`                                 | offer details referencing player                                     | Delete rows                                                              | Erasure                                                        |
| `trial_offer_events`                           | details_uri, scout_wallet linkage                                    | Delete rows                                                              | Erasure                                                        |
| `scout_bookmarks`                              | player reference                                                     | Delete rows                                                              | Erasure                                                        |
| `scout_player_notes` / `scout_player_notes_v2` | note_text / content (encrypted at rest under `NOTES_ENCRYPTION_KEY`) | Delete rows                                                              | Erasure                                                        |
| `events`                                       | payload JSON (wallet, metadata_uri, region, evidence_uri, free text) | Redact PII fields in-place; keep type/ledger/tx_hash/player_id structure | Legitimate interest — immutable indexer log with PII minimized |
| `webhook_dead_letters`                         | payload JSON referencing player                                      | Redact payload fields                                                    | Erasure / minimization                                         |
| `webhook_deliveries`                           | error_message may echo player data                                   | Replace with `[anonymized]` when matched                                 | Minimization                                                   |
| `idempotency_keys`                             | cached HTTP response bodies                                          | Delete rows whose `response` references player                           | Erasure                                                        |
| `saved_search_notifications`                   | player_id                                                            | Delete rows                                                              | Erasure                                                        |
| `audit_log_pii`                                | optional side-table JSON linked to hash-chained `audit_log`          | Delete rows referencing player (does **not** mutate `audit_log`)         | Erasure without breaking audit chain                           |
| IPFS pins (Pinata)                             | metadata / evidence CIDs                                             | Unpin (best-effort)                                                      | Erasure                                                        |

### Scout notes encryption (#1328)

Private scout notes are encrypted at rest with AES-256-GCM (`src/utils/fieldCipher.ts`,
purpose `notes`, env `NOTES_ENCRYPTION_KEY`). Plaintext exists only in memory on
read/write paths in `src/db/index.ts`. Legacy plaintext rows are still readable
until `npm run migrate-encrypt-notes` is run once in each environment.

After anonymization, the player will:

- **Not** appear in search results (`GET /api/players?...`) with any identifying data
- **Not** return PII from the profile endpoint (`GET /api/players/:playerId`)
- **Not** have recoverable profile history or scout notes
- **Not** have IPFS metadata pinned by this backend's Pinata account

The `player_id` surrogate key is retained so aggregate statistics (total player
count, progress_level distribution) remain valid.

---

## Non-Erasable Data (On-Chain)

ScoutOff records player registration and milestone events on the **Soroban
smart contract** (Stellar network). This data is architecturally immutable:

| Data                                                               | Why it cannot be erased                                                                          |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `player_registered` event (wallet, metadata_uri, position, region) | Soroban ledger entries are append-only; the contract has no `delete` or `update_player` function |
| Milestone approval/rejection events (player_id, evidence_uri)      | Same — on-chain events are permanent                                                             |
| Transaction hashes referencing the player                          | Stellar ledger is immutable                                                                      |

**This is by design.** The platform's value proposition is tamper-proof,
verifiable scouting data. On-chain immutability is explicitly documented here
so both users and compliance/support staff understand the boundary.

### IPFS Content on Other Gateways

When this backend unpins a CID from Pinata, the content may still be cached or
re-pinned by third-party IPFS gateways or nodes. The backend does not control
the broader IPFS network — unpinning is the strongest action available.

---

## Audit Trail

Every anonymization request is recorded in the append-only `audit_log` table:

```json
{
  "action": "player_anonymized",
  "player_id": "<surrogate key>",
  "cids_unpinned": 3,
  "requester": "<wallet or player_id>",
  "store_summary": { "...": "per-table counts only" },
  "timestamp": "2026-07-29T12:00:00.000Z"
}
```

The audit entry intentionally contains **no free-text PII** — only the
player_id surrogate, operational counts, and metadata. Hash-chained `audit_log`
rows are never updated in place. Optional operational PII that must be stored
alongside an audit row lives in `audit_log_pii` and is deleted on anonymization
(crypto-shredding of notes uses deletion of ciphertext plus optional key
rotation rather than mutating the chain).

---

## How to Request Anonymization

An authenticated player sends:

```
POST /api/players/:playerId/anonymize
Authorization: Bearer <player JWT>
```

No request body is required. The endpoint:

1. Verifies the caller owns the profile (JWT `sub` matches `playerId`)
2. Scrubs all off-chain PII listed above inside a DB transaction (idempotent)
3. Unpins IPFS CIDs (best-effort, non-blocking)
4. Invalidates player and milestone caches
5. Logs the event to the audit trail (counts only)
6. Returns a confirmation with per-store counts

Admin users cannot anonymize on behalf of a player — this is a self-service
action only. For admin-initiated deactivation (without full PII scrub), use
`POST /api/admin/players/:playerId/deactivate`.

## Scout account erasure (#2027)

Scouts (recruiters) can request full erasure of their off-chain wallet data via
`POST /api/scouts/:wallet/erase` (self-service, requires a fresh SEP-10 token
issued within the configured re-confirmation window) or the admin variant
`POST /api/admin/scouts/:wallet/erase`. Both flows share one per-table data
inventory (`src/utils/scoutDataInventory.ts`) with the data-export flow (#1497),
so erasure and export always agree on which tables hold scout data.

### Per-table decision

| Table                     | Decision      | Detail                                                                                                                       |
| ------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `scout_bookmarks`         | Delete        | All rows for the wallet                                                                                                      |
| `bookmark_folders`        | Delete        | All rows for the wallet                                                                                                      |
| `scout_player_notes`      | Delete        | Ciphertext rows deleted; per-scout key material rotated (crypto-shred) so any residual copy is unrecoverable                 |
| `scout_saved_searches`    | Delete        | All rows for the wallet                                                                                                      |
| `saved_search_notifications` | Delete     | All rows for the wallet                                                                                                      |
| `api_keys`                | Delete        | All keys for the wallet (immediate revocation)                                                                               |
| `webhook_subscriptions`   | Delete        | All subscriptions for the wallet                                                                                             |
| `webhook_deliveries`      | Delete        | All deliveries for the wallet's subscriptions                                                                                |
| `webhook_dead_letters`    | Delete        | All dead letters for the wallet's subscriptions                                                                              |
| `wallet_token_sessions`   | Delete        | All sessions for the wallet                                                                                                  |
| `idempotency_keys`        | Delete        | All keys scoped to the wallet                                                                                                |
| `profile_views`           | Pseudonymize  | Viewer wallet replaced with a salted hash of the wallet id; player reference and timestamp retained for aggregate counts    |
| `contact_unlocks`         | Pseudonymize  | Amounts and on-chain tx refs retained; wallet replaced with a salted hash                                                    |
| `subscriptions`           | Pseudonymize  | Amounts and on-chain tx refs retained; wallet replaced with a salted hash                                                    |
| `audit_log`               | Retain        | Hash-chained rows are never mutated; PII is redacted via the `audit_log_pii` side table (migration `030_audit_log_pii`)     |

The salt used for pseudonymization is a server-side secret; hashes are not
reversible and are not comparable across environments.

### Crypto-shredding of encrypted notes

Scout notes are encrypted at rest with AES-256-GCM (`src/utils/fieldCipher.ts`,
purpose `notes`). Erasure deletes the ciphertext rows **and** rotates any
per-scout key material, so even a stale backup of the ciphertext cannot be
decrypted. This is the strongest available guarantee for encrypted fields.

### Token revocation and SSE termination

Erasure adds the wallet to `tokenBlocklist` (revoking all outstanding JWTs and
SEP-10 tokens) and closes any open SSE sessions for the wallet before returning.

### Idempotency and resumability

The erasure runs as a single database transaction where possible. Long-running
parts (e.g. key rotation, external unpins) are executed as a resumable job with
persisted status, so a retry resumes rather than restarts. Running erasure a
second time succeeds and reports zero changes.

### Audit

Each erasure writes an `audit_log` entry with the actor, timestamp and
per-table counts only — never the erased data itself.

### On-chain data cannot be erased

Scout activity that touches the Soroban smart contract (transaction hashes,
on-chain references in `contact_unlocks` and `subscriptions`) is immutable and
**cannot** be erased. Erasure pseudonymizes the off-chain wallet reference
while retaining the on-chain transaction reference and amount, as required for
financial record-keeping.

## Retention and archives (#1506)

Retention is opt-in (`RETENTION_ENABLED=false` by default). Once enabled, the
default policies keep detailed profile views for 180 days, webhook attempts for
30 days, security events and unclaimed dead letters for 90 days, and live audit
records for 365 days. Expired idempotency responses and completed/failed
data-export jobs are removed at their existing `expires_at` deadline (no extra
retention days). Pending exports, claimed dead letters, and rows with null
timestamps are preserved. `RETENTION_POLICIES` replaces the whole policy list;
see the runbook for its JSON format and the bounded scheduler settings.

### Event retention (#2026)

The `events` table is the only durable copy of chain history (Soroban RPC keeps
only a short window), so it is **not** deleted by the default policies. Event
types are classified as either authoritative or non-authoritative:

- **Authoritative** types (`player_registered`, `milestone_*`, `role_*`,
  `scout_subscribed`, and any other type that feeds a projection, statistic or
  rebuild path) are never deleted. If a policy targets them, they are archived
  with `archive-with-checkpoint` — the same mechanism used for `audit_log`:
  compressed NDJSON written to durable storage first, then an HMAC-SHA256
  checkpoint binding the archive digest, row range and boundary hash, and only
  then the rows are removed. Archived events can be re-imported by the
  `scripts/import-event-archive.ts` script and verified against the checkpoint.
- **Non-authoritative** (purely informational) types may be deleted outright
  once they are older than the policy window.

Derived state is persisted rather than computed from `events` at query time:
`contract_role_memberships` is now a table maintained by the indexer (with a
rebuild path from archived and live events), so role grants older than the
retention window survive retention. Admin/validator statistics and
recommendations read the persisted projections.

Startup config validation rejects any `RETENTION_POLICIES` entry that would
delete authoritative event types, with an explicit error naming the offending
types. Operators who accept the loss of rebuildability can override this by
setting `RETENTION_ALLOW_EVENT_DELETE=true`; doing so is recorded in the audit
log. `GET /api/admin/retention/dry-run` reports, per policy, how many rows would
be deleted versus archived and lists the authoritative event types affected, so
the impact can be reviewed before enabling retention.

Archived event history and its checkpoints have no automatic deletion policy:
retain them together with the signing key for as long as the live projections
or rebuild paths depend on them. Event payloads may still contain PII that was
redacted in place (see the table above); treat archives as personal data under
the same lawful basis and handle erasure requests against archives through the
organization's approved process rather than editing an archive in place.

Old profile views become daily counts per player and viewer in
`profile_view_daily`. This preserves both lifetime views and exact unique
viewer counts, including viewers present in both recent and historical data.
The rollup still contains wallet identifiers and is personal data; it is not
an anonymous statistic. Player anonymization removes these rollups in the same
transaction as detailed views, serialized against retention. Any data-subject
export implementation must include the player's/viewer's daily rollups along
with recent raw views; it cannot reconstruct individual historical timestamps
from the rollup. The existing export controller is a scaffold; retention does
not turn its placeholder download handlers into a functioning export worker.

Audit pruning only archives a verified contiguous prefix of the hash chain.
An immutable JSON archive is flushed to storage before the database atomically
adds an HMAC-SHA256 checkpoint and removes that prefix. The checkpoint binds the
last id/hash, previous boundary, archive filename and SHA-256 digest. Verification
checks the latest signature and archive digest, then walks the live suffix from
that checkpoint. Missing keys, missing/corrupt archives and invalid signatures
fail verification; an archive failure prevents pruning. The PII side table
`audit_log_pii` is deliberately excluded from archives and its rows cascade on
pruning. Existing immutable audit fields can still identify individuals: protect
archives as compliance records, document the lawful retention basis, and handle
erasure requests against archive backups through the organization's approved
process. Never edit an archive in place to redact it, which breaks its digest.

Export expiry removes a persisted job's local archive before removing tokens
and job metadata. `DATA_EXPORT_ARCHIVE_DIR` constrains which files may be
deleted; symlinks resolving outside it cause the sweep to fail closed. An
already missing file is safe to clean up. External/object-store archives require
their own provider lifecycle policy; this engine never interprets a URL as a
local path. Archived audit history and its checkpoints have no automatic
deletion policy: retain them together with the signing key for as long as the
live chain depends on their boundary.
