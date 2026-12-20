# IP Reputation Scoring

See `src/services/ipReputation.ts` and `src/middleware/ipReputation.ts` for the
scoring implementation (score thresholds, decay rate, and whitelist/blacklist
behaviour).

## Restricted tier rate limit enforcement (#2078)

When an IP's score falls in the `restricted` tier (`75–89`),
`ipReputationMiddleware` enforces a per-minute rate limit backed by the shared
rate-limit store (`src/middleware/rateLimit.ts`, Redis when configured or
in-memory otherwise) keyed by `extractClientIp(req)`:

- **Configuration:** `RESTRICTED_RATE_LIMIT` (env var, integer `>= 1`, default
  `5` requests/minute) via `config.ipReputation.restrictedRateLimit`.
- **Headers:** Responses include standard rate-limit headers
  (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`) and keep
  the advisory `X-RateLimit-Reputation-Limit` header for compatibility.
- **Rejection response:** Exceeding the limit returns HTTP `429` with
  `Retry-After` and `{ success: false, error, code: "RATE_LIMITED" }`.
- **Metric:** Exported as `ip_reputation_restricted_rejected_total` on
  `/metrics`.
- **Exemptions:** Health and metrics endpoints (`/health`, `/ready`,
  `/metrics`, `/api(/v1|/v2)?/health/dependencies`) remain exempt.

## Known limitation: process-local storage only

Reputation scores are stored in a process-local in-memory map. They are
**not** shared across instances in a multi-instance deployment — a given
IP's score is fragmented per instance rather than tracked cross-instance.
See [issue #1100](https://github.com/scout-off/scout-off-backend/issues/1100)
for backing this store with Redis.
