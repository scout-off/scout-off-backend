# IP Reputation Scoring

See `src/services/ipReputation.ts` and `src/middleware/ipReputation.ts` for the
scoring implementation (score thresholds, decay rate, and whitelist/blacklist
behaviour).

## Scoring rules & configurable weights (#2077)

- **No self-reinforcing blocks:** The response-finish scoring hook is only
  attached when a request is passed to downstream routes. `429 RATE_LIMITED`
  responses emitted by `ipReputationMiddleware` itself include `Retry-After`
  and `code: "RATE_LIMITED"` and never add points, allowing blocked IPs to
  decay back to `normal` over time even while retrying.
- **Excluded non-abuse responses:** `GET`/`HEAD` `404`, `304`, `409`, `412`,
  and `401` responses with `code: "TOKEN_EXPIRED"` on non-auth routes add `0`
  points. `401`/`403` responses on `/auth/*` endpoints remain weighted.
- **Configurable point weights** (via `src/config.ts` / environment variables):
  - `IP_REPUTATION_POINTS_RATE_LIMIT_HIT` (default `5`)
  - `IP_REPUTATION_POINTS_ERROR_4XX` (default `1`)
  - `IP_REPUTATION_POINTS_ERROR_5XX` (default `2`)
  - `IP_REPUTATION_POINTS_AUTH_FAILURE` (default `10`)
  - `IP_REPUTATION_POINTS_BAD_USER_AGENT` (default `20`)

## Known limitation: process-local storage only

Reputation scores are stored in a process-local in-memory map. They are
**not** shared across instances in a multi-instance deployment — a given
IP's score is fragmented per instance rather than tracked cross-instance.
See [issue #1100](https://github.com/scout-off/scout-off-backend/issues/1100)
for backing this store with Redis.
