# Service Level Objectives (SLOs)

This document defines the service-level objectives for the main user journeys of the platform, the error budgets derived from them, the recording rules and multi-window burn-rate alerts that implement them, and the owners responsible for each SLO.

The alerting strategy follows the Google SRE Workbook approach: **multi-window, multi-burn-rate** alerts. Instead of paging on raw thresholds, we alert when the error budget is being consumed faster than sustainable, using a long window to confirm the burn and a short window to reset quickly once the incident is resolved.

---

## 1. SLO summary

| #     | User journey                             | SLI                                | Target                                    | Window  | Owner                          |
| ----- | ---------------------------------------- | ---------------------------------- | ----------------------------------------- | ------- | ------------------------------ |
| SLO-1 | Player API reads (`GET /api/players*`)   | Availability (non-5xx / total)     | **99.9%**                                 | 30 days | API Platform (`@api-platform`) |
| SLO-2 | Player API reads (`GET /api/players*`)   | Latency (p95 < 300 ms)             | **99.0%** of requests under 300 ms        | 30 days | API Platform (`@api-platform`) |
| SLO-3 | Auth token exchange (`POST /auth/token`) | Availability (non-5xx / total)     | **99.9%**                                 | 30 days | Identity (`@identity`)         |
| SLO-4 | Indexer freshness                        | Lag < N ledgers (default `N = 30`) | **99.0%** of scrape samples within budget | 30 days | Indexer (`@indexer`)           |
| SLO-5 | Webhook delivery                         | Delivery success (2xx / attempts)  | **99.0%**                                 | 30 days | Integrations (`@integrations`) |

> `N` for indexer freshness is configurable via the Helm value `slo.indexer.maxLagLedgers` (default `30`). The recording rules and alerts are generated from that value so the SLO and the alert threshold cannot drift apart.

---

## 2. Rationale

### SLO-1 / SLO-2 — Player API availability and latency

`GET /api/players*` is the primary read path for every client (web, mobile, partner integrations). It is the highest-traffic surface and the one users notice first.

- **99.9% availability** over 30 days allows ~43 minutes of full unavailability per month. This is achievable for a stateless read API backed by replicas and matches the expectations of partner integrations that retry with backoff.
- **p95 < 300 ms** is the threshold at which the UI starts to feel sluggish and client-side timeouts begin to fire. We track the _proportion of requests under 300 ms_ (99% of requests) rather than the raw p95 value because it composes cleanly into a good/total ratio and is robust to outliers.

### SLO-3 — Auth token exchange

Token exchange is a hard dependency for every authenticated request. A failure here is a full outage for authenticated users even if the rest of the system is healthy. 99.9% matches SLO-1 so the two do not mask each other: if auth is down, SLO-1 will also burn, but SLO-3 pages first because it is the root cause.

### SLO-4 — Indexer freshness

Users expect the indexer to reflect the chain tip within a small number of ledgers. A lag of more than `N` ledgers means search results, balances, and activity feeds are stale. We measure the _fraction of time_ the lag is within budget rather than the raw lag value, because a brief spike during catch-up after a restart is not user-visible, while sustained lag is.

### SLO-5 — Webhook delivery success

Webhook consumers rely on at-least-once delivery. A delivery success rate below 99% means consumers are missing events or building up retry backlogs. We count a delivery as successful when the endpoint returns 2xx on any attempt within the retry window; permanent failures (4xx after retries exhausted) count against the budget.

---

## 3. Error budgets

Each SLO has a 30-day rolling error budget. The burn-rate alerts below fire when the budget is being consumed faster than the target rate.

| SLO   | Target | Budget (30d)   | 1h burn @ 14.4x    | 6h burn @ 6x       | 3d burn @ 1x        |
| ----- | ------ | -------------- | ------------------ | ------------------ | ------------------- |
| SLO-1 | 99.9%  | 0.1% (≈43 min) | 2% of budget in 1h | 5% of budget in 6h | 10% of budget in 3d |
| SLO-2 | 99.0%  | 1.0% (≈7.2 h)  | 2% of budget in 1h | 5% of budget in 6h | 10% of budget in 3d |
| SLO-3 | 99.9%  | 0.1% (≈43 min) | 2% of budget in 1h | 5% of budget in 6h | 10% of budget in 3d |
| SLO-4 | 99.0%  | 1.0% (≈7.2 h)  | 2% of budget in 1h | 5% of budget in 6h | 10% of budget in 3d |
| SLO-5 | 99.0%  | 1.0% (≈7.2 h)  | 2% of budget in 1h | 5% of budget in 6h | 10% of budget in 3d |

Burn rate is defined as `error_rate / (1 - target)`. A burn rate of `14.4x` exhausts the 30-day budget in ~2 days; `6x` in ~5 days; `1x` in exactly 30 days.

---

## 4. Metrics and labels

All SLO metrics rely on **route templates**, never raw paths, so cardinality stays bounded and labels are stable across deploys.

| Metric                                 | Labels used                      | Notes                                                                      |
| -------------------------------------- | -------------------------------- | -------------------------------------------------------------------------- |
| `http_requests_total`                  | `route`, `method`, `status`      | `route` is the template, e.g. `/api/players/:id`, not `/api/players/1234`. |
| `http_request_duration_seconds_bucket` | `route`, `method`, `le`          | Histogram; used for the latency SLI.                                       |
| `auth_token_exchange_total`            | `result` (`success` / `failure`) | Emitted by the identity service.                                           |
| `indexer_lag_ledgers`                  | `component`                      | Gauge; current lag in ledgers.                                             |
| `webhook_delivery_attempts_total`      | `result` (`success` / `failure`) | Counts every attempt; success = 2xx.                                       |

If a new route is added, it must use the route template in the `route` label. Raw paths are rejected in review.

---

## 5. Recording rules

Recording rules are defined in `helm/<chart>/templates/prometheusrule.yaml` and are rendered only when `slo.enabled=true`. They produce the good/total event counters that the burn-rate alerts consume.

### SLO-1 — Player API availability

- `slo:player_api_requests:rate5m` — total request rate for `GET /api/players*`
- `slo:player_api_errors:rate5m` — 5xx request rate for `GET /api/players*`
- `slo:player_api_availability:ratio_rate5m` — `1 - errors/total`
- `slo:player_api_availability:ratio_rate1h`, `...:ratio_rate6h`, `...:ratio_rate3d` — long-window ratios for burn-rate alerts

### SLO-2 — Player API latency

- `slo:player_api_latency_good:rate5m` — requests under 300 ms
- `slo:player_api_latency_total:rate5m` — all requests
- `slo:player_api_latency:ratio_rate5m` — good/total
- `slo:player_api_latency:ratio_rate1h`, `...:ratio_rate6h`, `...:ratio_rate3d`

### SLO-3 — Auth token exchange

- `slo:auth_token_exchange_good:rate5m`
- `slo:auth_token_exchange_total:rate5m`
- `slo:auth_token_exchange:ratio_rate5m`, `...:ratio_rate1h`, `...:ratio_rate6h`, `...:ratio_rate3d`

### SLO-4 — Indexer freshness

- `slo:indexer_fresh:ratio_rate5m` — fraction of samples with `indexer_lag_ledgers <= N`
- `slo:indexer_fresh:ratio_rate1h`, `...:ratio_rate6h`, `...:ratio_rate3d`

### SLO-5 — Webhook delivery

- `slo:webhook_delivery_good:rate5m`
- `slo:webhook_delivery_total:rate5m`
- `slo:webhook_delivery:ratio_rate5m`, `...:ratio_rate1h`, `...:ratio_rate6h`, `...:ratio_rate3d`

---

## 6. Burn-rate alerts

Each SLO gets the same three-tier alert set. All alerts carry `severity`, `slo`, and `owner` labels so routing and dashboards can group by SLO.

| Alert                                    | Long window | Short window | Burn rate | Severity   | Action                       |
| ---------------------------------------- | ----------- | ------------ | --------- | ---------- | ---------------------------- |
| `SLOPlayerApiAvailabilityBurnRateFast`   | 1h          | 5m           | 14.4x     | `critical` | Page on-call                 |
| `SLOPlayerApiAvailabilityBurnRateMedium` | 6h          | 30m          | 6x        | `warning`  | Ticket / next business day   |
| `SLOPlayerApiAvailabilityBurnRateSlow`   | 3d          | 6h           | 1x        | `info`     | Review in weekly SLO meeting |
| `SLOPlayerApiLatencyBurnRateFast`        | 1h          | 5m           | 14.4x     | `critical` | Page on-call                 |
| `SLOPlayerApiLatencyBurnRateMedium`      | 6h          | 30m          | 6x        | `warning`  | Ticket                       |
| `SLOPlayerApiLatencyBurnRateSlow`        | 3d          | 6h           | 1x        | `info`     | Review                       |
| `SLOAuthTokenExchangeBurnRateFast`       | 1h          | 5m           | 14.4x     | `critical` | Page on-call                 |
| `SLOAuthTokenExchangeBurnRateMedium`     | 6h          | 30m          | 6x        | `warning`  | Ticket                       |
| `SLOAuthTokenExchangeBurnRateSlow`       | 3d          | 6h           | 1x        | `info`     | Review                       |
| `SLOIndexerFreshnessBurnRateFast`        | 1h          | 5m           | 14.4x     | `critical` | Page on-call                 |
| `SLOIndexerFreshnessBurnRateMedium`      | 6h          | 30m          | 6x        | `warning`  | Ticket                       |
| `SLOIndexerFreshnessBurnRateSlow`        | 3d          | 6h           | 1x        | `info`     | Review                       |
| `SLOWebhookDeliveryBurnRateFast`         | 1h          | 5m           | 14.4x     | `critical` | Page on-call                 |
| `SLOWebhookDeliveryBurnRateMedium`       | 6h          | 30m          | 6x        | `warning`  | Ticket                       |
| `SLOWebhookDeliveryBurnRateSlow`         | 3d          | 6h           | 1x        | `info`     | Review                       |

The fast alert requires **both** the long and short window to exceed the burn rate, which prevents a single spike from paging. The short window also makes the alert resolve quickly once the incident is fixed.

### Relationship to existing threshold alerts (#1528)

The existing threshold alerts in `prometheusrule.yaml` are **kept** for backwards compatibility and for signals that are not user-journey SLOs. The SLO burn-rate alerts **supersede** the following threshold alerts for paging purposes:

| Existing alert       | Superseded by                          | Notes                                                                      |
| -------------------- | -------------------------------------- | -------------------------------------------------------------------------- |
| `IndexerLagHigh`     | `SLOIndexerFreshnessBurnRateFast`      | Keep as `info` for visibility; do not page on it.                          |
| `DLQDepthHigh`       | `SLOWebhookDeliveryBurnRateFast`       | DLQ depth is a leading indicator; the SLO alert is the user-facing signal. |
| `TierDivergenceHigh` | `SLOPlayerApiAvailabilityBurnRateFast` | Keep as `warning`; divergence usually manifests as availability burn.      |
| `ErrorRateHigh`      | `SLOPlayerApiAvailabilityBurnRateFast` | Keep as `warning`; the SLO alert is the paging signal.                     |

Threshold alerts that are **not** superseded (e.g. infrastructure alerts, certificate expiry, disk pressure) remain unchanged.

---

## 7. Dashboards

The Grafana dashboard is shipped with the Helm chart at:

```
helm/<chart>/dashboards/slo-overview.json
```

When `slo.dashboard.enabled=true`, the chart renders a ConfigMap labelled `grafana_dashboard: "1"` so the Grafana sidecar imports it automatically. The dashboard contains:

- **SLO overview** — current 30-day attainment per SLO, error budget remaining, and burn rate.
- **Burn-rate panels** — one row per SLO showing the 1h/5m, 6h/30m, and 3d/6h burn rates against the alert thresholds.
- **Error budget burndown** — 30-day burndown chart per SLO.
- **Request/latency breakdown** — by `route` template for the player API.
- **Indexer lag** — current lag vs. the configured `N`.
- **Webhook delivery** — success rate and retry volume.

To import manually: Grafana → Dashboards → Import → upload `slo-overview.json` → select the Prometheus data source.

---

## 8. Testing

Recording rules and alerts are validated in CI with `promtool`:

```bash
# Validate rule syntax and expressions
promtool check rules helm/<chart>/templates/prometheusrule.yaml

# Run unit tests, including a simulated burn scenario
promtool test rules helm/<chart>/tests/prometheusrule_test.yaml
```

The unit test file includes a **simulated burn scenario** for each SLO: it feeds synthetic samples that consume the error budget at 14.4x over a 1h window and asserts that the corresponding `...BurnRateFast` alert fires, and that it does not fire when the burn rate is below threshold. CI runs both commands on every PR that touches `helm/` or `docs/slo.md`.

---

## 9. Ownership and review

- Each SLO has a named owner team (see the table in §1). The owner is responsible for the SLI implementation, the recording rules, and responding to burn-rate alerts.
- SLOs are reviewed **quarterly** in the reliability review meeting. Targets may be tightened as reliability improves; they should not be loosened without a documented incident review.
- Changes to SLO targets, recording rules, or burn-rate thresholds require approval from the owning team and a review of the `promtool` test results.
- New user journeys should add an SLO here, a recording rule, a burn-rate alert set, and a `promtool` test before launch.
