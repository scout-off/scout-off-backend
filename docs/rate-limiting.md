# Rate Limiting Documentation

## Overview

The ScoutOff backend implements multi-dimensional rate limiting to protect against abuse while maintaining availability. Rate limits are applied across multiple namespaces (per-IP, per-wallet, per-endpoint) with configurable thresholds and window sizes.

**Key design principle:** Rate limiting uses **fail-open** — if the rate limiter cannot make a decision (e.g., Redis connection down), requests are allowed through. This prioritizes availability over strict enforcement.

## Architecture

Rate limiting is implemented in two layers:

1. **In-memory store (default):** Each backend instance maintains its own rate limit counters in a JavaScript `Map`. Suitable for single-instance deployments or development. No external dependencies.

2. **Redis store (optional):** When `REDIS_URL` is set, the rate limiter can be extended to use Redis for shared state across multiple backend instances. (Implementation TBD.)

## Limiters

### 1. IP-Based Global Rate Limiter

Limits requests per IP address across all endpoints (except health checks).

**Namespace:** `ip`

**Configuration:**

- `RATE_LIMIT_ENABLED`: Enable/disable all rate limiting (default: `true`)
- `RATE_LIMIT_WINDOW_MS`: Time window in milliseconds (default: `60000` = 1 second)
- `RATE_LIMIT_MAX`: Max requests per window per IP (default: `60`)

**Example:** With defaults, each IP can make 60 requests per 60 seconds (1 req/sec average).

**Where applied:** Most API endpoints, including:

- `GET /api/players`
- `GET /api/validators`
- `POST /api/auth/challenge`
- All other public and authenticated endpoints (except health/ready probes)

**Use case:** Protect against general flooding attacks or misbehaving clients.

### 2. Authentication Rate Limiter

Auth routes use two independent limits per endpoint: a broad per-IP ceiling to
protect the service and a stricter per-account ceiling to prevent an attacker
from evading limits by switching IP addresses. Challenge, token, and refresh
requests each have separate namespaces, so one step in a normal login does not
consume another step's quota.

**Namespaces:** `auth:challenge`, `auth:token`, and `auth:refresh`

**Configuration:**

- `AUTH_RATE_LIMIT_WINDOW_MS`: Time window in milliseconds (default: `60000` = 1 minute)
- `AUTH_RATE_LIMIT_MAX`: Max requests per account and endpoint per window (default: `5`)
- `AUTH_RATE_LIMIT_IP_MAX`: Max requests per endpoint and IP per window (default: `60`)

**Example:** Each account can make up to 5 requests to each auth endpoint per
minute, while a shared IP can make up to 60 requests to each endpoint.

**Where applied:**

- `GET /auth/challenge` — keyed by validated Stellar account
- `POST /auth/token` — keyed by the source account extracted from the transaction
- `POST /auth/refresh` — keyed by the verified refresh token's account

Malformed or unidentifiable auth requests still count against the per-IP
ceiling. Account counters are shared across IPs when Redis is configured.

### 3. Wallet-Based Rate Limiter

Limits requests per authenticated wallet (when `req.account` is present).

**Namespace:** `wallet`

**Configuration:** Same as global limiter (currently uses `RATE_LIMIT_WINDOW_MS` and `RATE_LIMIT_MAX`).

**Example:** Each authenticated wallet can make 60 requests per 60 seconds, independent of IP.

**Where applied:** Endpoints that extract `req.account` from JWT and apply wallet-level limits.

**Use case:** Prevent a single compromised key from consuming all quota.

**Note:** If a wallet is compromised, the attacker can still make 60 requests per minute. Wallet revocation or rotation is the primary defense; rate limiting is an additional layer.

### 4. Milestone Evidence Submission Rate Limiter

Protects the validator milestone submission endpoint against evidence upload flooding and automated abuse.

**Namespace:** `validator-milestone`

**Configuration:**

- `MILESTONE_RATE_WINDOW_MS`: Time window in milliseconds (default: `60000` = 1 minute)
- `MILESTONE_RATE_MAX`: Max evidence submission requests per window per caller (default: `10`)

**Example:** Each caller IP/validator can submit up to 10 milestone evidence payloads per 60 seconds.

**Where applied:**

- `POST /api/validators/milestone` (and versioned aliases `/api/v1/validators/milestone`, `/api/v2/validators/milestone`)

**Use case:** Submitting milestone evidence triggers schema validation, Pinata IPFS file downloading/re-pinning, and Soroban on-chain verification. Restricting submissions per caller prevents denial-of-service and storage abuse.

**Interaction with per-player rate limits:** This caller-level limiter works in tandem with the per-player rate limiter (`MILESTONE_PLAYER_RATE_WINDOW_MS` / `MILESTONE_PLAYER_RATE_MAX`, default 10 submissions per player per hour, issue #1137). A validator submitting evidence is checked against both: their own burst rate (`MILESTONE_RATE_*`) and the target player's submission limit.

### 5. Expensive Scout Read Rate Limiter

Some scout read endpoints are far more expensive than the rest of the API:
recommendations score up to 10,000 players on a cache miss, running a saved
search performs two player queries, and the dashboard performs several
unbounded queries plus a Soroban simulation. These endpoints get a dedicated
per-account budget on top of the global per-IP limiter, so a single
authenticated wallet (or a leaked API key) cannot drive sustained heavy load
and cannot defeat the recommendations cache by cycling `pageSize`/cursor values.

**Namespaces:** `scout:recommendations`, `scout:saved-search-run`, `scout:dashboard`

**Keying:** The limiter is keyed by the authenticated account rather than the
client IP — `wallet:<account>` for JWT-authenticated requests, or
`apikey:<id>` when the request is authenticated with an API key. Requests that
carry no authenticated identity fall back to the global per-IP limiter only.

**Configuration:**

- `SCOUT_EXPENSIVE_RATE_WINDOW_MS`: Time window in milliseconds (default: `60000` = 1 minute)
- `SCOUT_EXPENSIVE_RATE_MAX`: Max requests per account and endpoint group per window (default: `30`)

**Example:** With defaults, each wallet can make up to 30 requests per minute
to each expensive scout endpoint group, independent of how many IPs it uses.

**Where applied:**

- `GET /api/scout/recommendations` — namespace `scout:recommendations`
- `POST /api/scout/saved-searches/:id/run` — namespace `scout:saved-search-run`
- `GET /api/scout/dashboard` — namespace `scout:dashboard`

**Isolation:** Each endpoint group has its own namespace and each wallet has
its own counter within that namespace. Two wallets behind the same IP each get
their own full budget, and exhausting one endpoint group (e.g. recommendations)
does not consume the budget of another (e.g. dashboard). Counters are shared
across instances when Redis is configured, and fail open like every other
limiter.

**429 response:** Exceeding the limit returns `429` with the standard error
body (`{ "success": false, "error": "Too many requests, please try again later" }`)
plus `Retry-After` (seconds until the window resets) and the `RateLimit-*`
headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`)
consistent with the rest of the API.

## Namespacing & Isolation

Rate limit namespaces are completely isolated — they do not share counters. This prevents spurious interactions:

**Example:** Suppose we have two limiters:

- Limiter A: 60 requests per 60 seconds per IP
- Limiter B: 10 requests per 60 seconds per IP

These do NOT interfere with each other. Each maintains its own `Map<ip, { count, resetAt }>`. If an IP hits Limiter B's limit (10 requests), it does not affect Limiter A — the IP can still make 60 requests per 60 seconds in Limiter A's window.

The namespace key (e.g., `ip` or `wallet`) ensures lookups happen in separate storage buckets.

## 429 Too Many Requests Response

When a client exceeds a rate limit, the server responds with HTTP 429:

**Status Code:** `429`

**Response Body:**

```json
{
  "success": false,
  "error": "Too many requests, please try again later"
}
```

**Response Headers:**

```
Retry-After: 45
```

The `Retry-After` header (in seconds) tells the client how long to wait before retrying. The value is calculated as:

```
retryAfterSeconds = ceil((resetAt - now) / 1000)
```

Where `resetAt` is when the current rate limit window closes.

**Client behavior:** Well-behaved HTTP clients (and tools like curl with `--retry-after`) will wait the specified duration before retrying. Misbehaving clients may ignore the header and retry immediately, in which case they'll hit the limit again.

## Fail-Open Policy

If the rate limiter encounters an error (e.g., Redis connection lost, in-memory store corruption), it **fails open**: requests are allowed through without enforcement.

**Rationale:** An outage in the rate limiter should not cascade into an outage of the entire API. It's better to briefly lose rate limit protection than to block legitimate traffic.

**Example:**

```typescript
try {
  const entry = hits.get(ip);
  // ... rate limit logic ...
} catch (err) {
  logger.warn(`[rateLimit] error: ${err.message}`);
  next(); // Allow the request through
}
```

**Implications:**

- A Redis failure temporarily disables rate limiting across instances
- Attackers could exploit the window to send more requests
- Monitoring should alert on rate limiter errors so operators can investigate

**Mitigation:**

- Monitor rate limiter error logs
- Maintain Redis with high availability (replication, failover)
- Consider periodic health checks of the rate limiter itself

## Configuration

### Per-Environment Defaults

**Development** (`NODE_ENV=development`):

- `RATE_LIMIT_ENABLED=true`
- `RATE_LIMIT_WINDOW_MS=60000`
- `RATE_LIMIT_MAX=60`
- `AUTH_RATE_LIMIT_MAX=5`
- `AUTH_RATE_LIMIT_IP_MAX=60`
- `SCOUT_EXPENSIVE_RATE_WINDOW_MS=60000`
- `SCOUT_EXPENSIVE_RATE_MAX=30`

**Test** (`NODE_ENV=test`):

- `RATE_LIMIT_ENABLED=true` (typically disabled in tests via middleware)
- `RATE_LIMIT_MAX=1000` (high, to avoid test flakiness)
- `AUTH_RATE_LIMIT_MAX=1000`
- `AUTH_RATE_LIMIT_IP_MAX=1000`

**Staging** (`NODE_ENV=staging`):

- Same as production defaults (see below)

**Production** (`NODE_ENV=production`):

- `RATE_LIMIT_ENABLED=true`
- `RATE_LIMIT_WINDOW_MS=60000`
- `RATE_LIMIT_MAX=60` (1 req/sec average)
- `AUTH_RATE_LIMIT_MAX=5`
- `MILESTONE_RATE_WINDOW_MS=60000`
- `MILESTONE_RATE_MAX=10`
- `AUTH_RATE_LIMIT_IP_MAX=60`
- `SCOUT_EXPENSIVE_RATE_WINDOW_MS=60000`
- `SCOUT_EXPENSIVE_RATE_MAX=30`

### Adjusting Limits

**To allow more requests from trusted IPs:**

```env
RATE_LIMIT_MAX=200
```

This increases the global limit to 200 requests per 60 seconds per IP. If you have a trusted partner or internal service making bulk requests, this may be necessary. Consider IP allowlisting as an alternative if available.

**To tighten per-account auth limits:**

```env
AUTH_RATE_LIMIT_MAX=3
AUTH_RATE_LIMIT_WINDOW_MS=300000  # 5-minute window instead of 1-minute
```

This allows only 3 requests per endpoint, per account, per 5 minutes.

**To tighten expensive scout read limits:**

```env
SCOUT_EXPENSIVE_RATE_MAX=10
SCOUT_EXPENSIVE_RATE_WINDOW_MS=300000  # 5-minute window instead of 1-minute
```

This allows only 10 requests per wallet, per expensive scout endpoint group,
per 5 minutes.

**To disable rate limiting entirely (not recommended):**

```env
RATE_LIMIT_ENABLED=false
```

Rate limiting is disabled globally. All requests are allowed. Use only for testing or if you have external rate limiting (e.g., WAF or API gateway).

## Metrics & Monitoring

### Logging

Rate limit enforcement is logged at `warn` or `info` level (depending on logger config). No log entries are emitted for allowed requests — only for hits and blocks.

**Hit (request blocked):**

```
[rateLimit] IP=192.0.2.1 exceeded max=60 in window=60000ms, next reset in 45s
```

**Errors:**

```
[rateLimit] error: Redis connection lost — failing open
```

### Tracking

Recommended metrics to expose (via Prometheus or similar):

- `rate_limit_hits_total{namespace="ip", endpoint="/api/players"}` — Total 429 responses
- `rate_limit_resets_total{namespace="wallet"}` — Total window resets
- `rate_limit_errors_total{namespace="ip"}` — Total limiter errors (fail-open incidents)

### Alerting

- Alert if `rate_limit_errors_total` is increasing (indicates Redis or store problems)
- Alert if a single IP is hitting the limit repeatedly (possible attacker, or legitimate bulk client needing a higher limit)

## Routes & Endpoints

### Exempted from Rate Limiting

The following endpoints bypass rate limiting entirely:

- `GET /health` — Liveness check
- `GET /health/liveness` — Liveness check (alias)
- `GET /health/readiness` — Readiness check
- `GET /ready` — Readiness check (alias)
- `GET /metrics` — Prometheus metrics

These are exempted because they are health probes and should not be subject to rate limiting, which could give false negatives during monitoring.

**Configuration:** The exempted paths are defined in `config.requestLog.skipPaths` and can be customized via `LOG_SKIP_PATHS` env var.

### Subject to Rate Limiting

All other endpoints are subject to rate limiting:

- `GET /api/players`
- `POST /api/auth/challenge`
- `POST /api/auth/token`
- `GET /api/validators`
- `POST /api/validators/milestone` (governed by `MILESTONE_RATE_*` and `MILESTONE_PLAYER_RATE_*`)
- `GET /api/scout/recommendations` (governed by `SCOUT_EXPENSIVE_RATE_*`, keyed per wallet)
- `POST /api/scout/saved-searches/:id/run` (governed by `SCOUT_EXPENSIVE_RATE_*`, keyed per wallet)
- `GET /api/scout/dashboard` (governed by `SCOUT_EXPENSIVE_RATE_*`, keyed per wallet)
- `POST /api/admin/*` (high-value operations — consider stricter limits)
- Any endpoint not explicitly exempted

## Best Practices

1. **Monitor for attacks:** Set up alerts on rate limit hit rate. A sudden spike may indicate an active attack.

2. **Use IP allowlisting:** For trusted internal services or partners making bulk requests, implement IP allowlisting to bypass rate limits. (This is application-level; not yet implemented in the rate limiter.)

3. **Test before production:** Load test your rate limits in staging to ensure legitimate peak traffic does not trigger false positives.

4. **Keep Redis healthy:** If using Redis, monitor its connectivity and latency. A slow Redis can cause fail-open incidents.

5. **Document your limits:** Communicate rate limits to API consumers. Publish SLA docs stating the limits.

6. **Consider per-endpoint limits:** Currently, all endpoints share the same limit. Future versions may implement per-endpoint configurability.

7. **Rotate compromised keys:** If a wallet is rate-limited due to abuse, rotate the associated secret key immediately.

## Implementation Details

**Source:** `src/middleware/rateLimit.ts`

**Key functions:**

- `rateLimit(options)` — Global IP-based limiter middleware
- `walletRateLimit(options)` — Per-wallet limiter middleware
- `authRateLimit()` — Auth-specific limiter (stricter)
- `scoutExpensiveRateLimit(namespace)` — Per-account limiter for the expensive scout read endpoints

**State storage:** In-memory `Map<string, { count, resetAt }>` (per-instance)

**Window reset logic:**

```typescript
const now = Date.now();
if (!entry || now >= entry.resetAt) {
  // Window has expired, reset the counter
  hits.set(ip, { count: 1, resetAt: now + windowMs });
  return next(); // Allow this request
}
```

## Troubleshooting

### "Too many requests" errors in logs

**Symptom:** Legitimate clients are getting 429 responses.

**Causes:**

1. Rate limit is too low for your traffic profile
2. A bot or attacker is consuming quota
3. A single client is retrying aggressively

**Solution:**

1. Check `RATE_LIMIT_MAX` — increase if needed
2. Identify the IP in logs and decide: allowlist it, block it, or investigate
3. Add monitoring to detect this pattern earlier

### Rate limiter not enforcing (requests always allowed)

**Symptom:** Clients making thousands of requests without hitting 429.

**Causes:**

1. `RATE_LIMIT_ENABLED=false` (disabled)
2. Middleware not mounted on a route
3. Fail-open due to an error

**Solution:**

1. Check `config.rateLimit.enabled` — should be `true`
2. Verify middleware is applied to all routes (check `src/routes/`)
3. Check logs for `[rateLimit] error:` entries

### Per-IP limits working, but per-wallet limits not enforced

**Symptom:** High-traffic wallet not being rate-limited.

**Causes:**

1. `req.account` not being set (JWT not authenticated)
2. Wallet limiter middleware not mounted
3. Wallet limiter has a higher threshold than IP limiter

**Solution:**

1. Verify JWT is being validated before the wallet limiter
2. Check middleware order in router
3. Review config for wallet vs. IP thresholds

### Expensive scout endpoints not rate-limited per wallet

**Symptom:** A single wallet can hammer recommendations, saved-search run, or
the dashboard without hitting 429.

**Causes:**

1. `req.account` not being set (JWT not authenticated before the limiter)
2. `SCOUT_EXPENSIVE_RATE_MAX` set very high or the window set very wide
3. Fail-open due to a store error

**Solution:**

1. Verify authentication middleware runs before `scoutExpensiveRateLimit`
2. Review `SCOUT_EXPENSIVE_RATE_MAX` / `SCOUT_EXPENSIVE_RATE_WINDOW_MS`
3. Check logs for `[rateLimit] error:` entries

## References

- [Rate Limiter Implementation](../src/middleware/rateLimit.ts)
- [Rate Limiter Tests](../tests/middleware/rateLimit.test.ts)
- [Config: Rate Limit Settings](../src/config.ts#L118-L127)
- [DEPLOYMENT.md: Rate Limiting Section](../DEPLOYMENT.md#rate-limiting)
