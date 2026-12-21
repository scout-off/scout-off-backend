# IP Reputation Scoring

See `src/services/ipReputation.ts` for the scoring implementation (score
thresholds, decay rate, and whitelist/blacklist behaviour).

## Configuration

The following values are configurable via environment variables (defaults
shown):

- `IP_REPUTATION_DECAY_RATE` — per-hour score decay rate, must be between
  0 and 1 (default: `0.1`).
- `IP_REPUTATION_DEGRADED_DELAY_MS` — added delay in milliseconds applied to
  degraded-tier requests, 0–5000 (default: `500`).
- `IP_REPUTATION_RESTRICTED_LIMIT` — advisory request limit for the
  restricted tier, must be ≥ 1 (default: `5`).

## Known limitation: process-local storage only

Reputation scores are stored in a process-local in-memory map. They are
**not** shared across instances in a multi-instance deployment — a given
IP's score is fragmented per instance rather than tracked cross-instance.
See [issue #1100](https://github.com/scout-off/scout-off-backend/issues/1100)
for backing this store with Redis.
