# Operator Runbook

This runbook maps common incidents to their diagnosis steps and the exact
commands to resolve them.

> **Preferred tool for operator tasks: `scout-off-admin` CLI (issue #1823)**
>
> The CLI is built into the runtime image. Use it instead of raw `curl` or SQL
> wherever possible — it uses the same service layer as the HTTP controllers,
> writes audit log entries, and refuses destructive operations in production
> without `--yes`.
>
> ```bash
> # In the running container or locally (requires DB access):
> node dist/cli/index.js --help
>
> # Always pass --operator <your-name> for mutating commands:
> node dist/cli/index.js reindex start --from 12345 --operator alice --yes
> node dist/cli/index.js dlq list --limit 20
> node dist/cli/index.js tokens revoke --jti <jti> --operator alice --yes
> node dist/cli/index.js flags set GRAPHQL_ENABLED true --reason "re-enabling" --operator alice --yes
> node dist/cli/index.js audit verify
> node dist/cli/index.js migrate status
> ```
>
> See `src/cli/index.ts` for the full command reference.

An admin JWT is still needed for endpoints not covered by the CLI
(`<ADMIN_JWT>` below — obtain one via `POST /auth/token` with an admin
wallet, see [docs/auth.md](auth.md)).

Every command below is idempotent and safe to re-run, which is exactly what you
want during an incident. When in doubt, **observe before acting**: read the
metrics and the DB, form a hypothesis, then act.

## Reading the signals

Start every investigation with the health and metrics endpoints:

| Endpoint       | What it tells you                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`  | Process liveness, Stellar RPC reachability (`healthStatus.stellar`), DB probe (`healthStatus.db`)                                                                                                                                                                                                                                                                                                                                                              |
| `GET /ready`   | Readiness: `ipfs`, `db`, `stellar` — returns `503`/`degraded` when any dependency is down                                                                                                                                                                                                                                                                                                                                                                      |
| `GET /metrics` | Prometheus metrics: `indexer_ledger_lag`, `scout_off_indexer_last_success_timestamp_seconds`, `scout_off_indexer_poll_failures_total`, `scout_off_circuit_breaker_state`, `scout_off_circuit_breaker_transitions_total`, `http_requests_total`, `http_errors_total`, `db_query_duration_seconds`, `soroban_rpc_duration_seconds`, `webhook_delivery_total`, `scout_off_webhook_dead_letters_total`, `ip_reputation_blocked_total`, `sse_connections_active`, … |

**`indexer_ledger_lag`** is the single most useful indexer signal: ledgers
behind the chain tip after the last poll. It is exposed as
`indexer_ledger_lag` on `/metrics` and a warning is logged when it exceeds
`INDEXER_LAG_WARN_THRESHOLD` (default `100`). Small, transient lag is normal
(polls run every `INDEXER_POLL_INTERVAL_MS`, default 5 s, and
`INDEXER_FINALITY_MARGIN` — default `10` ledgers —
intentionally treats the tip as non-final); persistent three-figure lag is not.

`scout_off_indexer_last_success_timestamp_seconds` is the Unix timestamp of the
last successful poll, including successful polls that found no events.
`scout_off_indexer_poll_failures_total` counts failed polls since process start.
Alert when the indexer has not polled successfully for more than a minute:

```promql
time() - scout_off_indexer_last_success_timestamp_seconds > 60
```

Circuit breaker gauges use `0` for closed, `1` for half-open, and `2` for open.
Inspect `scout_off_circuit_breaker_state{breaker="stellar"}` and
`scout_off_circuit_breaker_state{breaker="ipfs"}` for current state;
`scout_off_circuit_breaker_transitions_total{breaker,to}` counts transitions
by destination state.

## Prometheus alerts

The Helm chart can install a `ServiceMonitor` and a `PrometheusRule`
(`metrics.serviceMonitor.enabled=true` / `metrics.prometheusRule.enabled=true`,
see [DEPLOYMENT.md → Monitoring](../DEPLOYMENT.md#6a-monitoring-prometheus-operator)).
Every alert below references metrics the backend actually exports and can be
tuned or disabled under `metrics.prometheusRule.rules.<name>`.

| Alert                       | Signal                                                        | First response                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ScoutOffIndexerLagHigh`    | `indexer_ledger_lag > 100` for 10m                            | Check `GET /health` → `healthStatus.stellar` and the RPC provider. If RPC is healthy, check indexer poll errors and [replay](#targeted-replay-vs-full-reindex) the gap.                                                                           |
| `ScoutOffWebhookDLQGrowing` | `sum(scout_off_webhook_dead_letters_total) > 100` for 15m     | Inspect `GET /api/admin/webhooks/dead-letters`, then [drain the dead-letter queue](#draining-the-dead-letter-queue). A permanently failing subscriber must be fixed or removed, not replayed forever.                                             |
| `ScoutOffTierDivergence`    | `increase(scout_off_tier_divergence_total[1h]) > 0`           | A `milestone_approved` event was missed. Compare the player's milestones with the stored tier and run a [targeted replay](#targeted-replay-vs-full-reindex) over the approval range.                                                              |
| `ScoutOffStuckPins`         | `stuck_pending_pins_count > 0` for 30m                        | Check `PINATA_API_KEY`/`PINATA_SECRET` and Pinata status. Pending pins past their retry budget need a manual retry once IPFS is reachable (see [docs/ipfs-pinata-gateway.md](ipfs-pinata-gateway.md)).                                            |
| `ScoutOffHigh5xxRate`       | 5xx ratio > 5% for 5m                                         | Check `http_errors_total{range="5xx"}` by route, the structured error logs (with `X-Correlation-ID`), `/health` and `/ready`. Most 5xx bursts are a dependency outage (RPC, DB, IPFS) or a bad deploy — roll back if the rate started at rollout. |
| `ScoutOffNotReady`          | pod unready for 10m (kube-state-metrics; disabled by default) | `GET /ready` on the pod: `db`, `ipfs` or `stellar` is failing. Readiness also fails while the pod is draining, so check whether a rollout is in progress before restarting anything.                                                              |

To silence or retune an alert during an incident, change its `enabled`,
`threshold`, `for` or `severity` under `metrics.prometheusRule.rules` and run
`helm upgrade` — do not edit the generated PrometheusRule directly.

### SLO burn-rate alerts (#2031)

The service-level objectives, their rationale and owners are defined in
[docs/slo.md](slo.md). The chart ships Google-SRE-style multi-window,
multi-burn-rate alerts for each SLO, gated by
`metrics.prometheusRule.sloAlerts.enabled` (default `false`). They consume the
recording rules (`scout_off:slo_*`) that the same chart installs; the recording
rules are required for the alerts to evaluate.

| Burn rate | Long window | Short window | Severity | Meaning                                                       |
| --------- | ----------- | ------------ | -------- | ------------------------------------------------------------- |
| 14.4x     | 1h          | 5m           | critical | 2 % of the 30-day error budget consumed in one hour — page.   |
| 6x        | 6h          | 30m          | warning  | 5 % of the error budget consumed in six hours — ticket.       |
| 1x        | 3d          | 6h           | info     | Budget is being consumed at the sustainable rate — review.    |

The short window is required so the alert clears quickly once the burn stops.
Alert names follow `ScoutOffSlo<Objective>BurnRate<Severity>` (for example
`ScoutOffSloPlayersAvailabilityBurnRateCritical`).

**Superseded threshold alerts:** once the SLO alerts are enabled and have been
observed for a full budget window, the following threshold alerts are
superseded and can be disabled under `metrics.prometheusRule.rules.<name>`:

| Threshold alert          | Superseded by SLO alert(s)                                   |
| ------------------------ | ------------------------------------------------------------ |
| `ScoutOffHigh5xxRate`    | Availability burn-rate alerts for the API surfaces.          |
| `ScoutOffIndexerLagHigh` | Indexer freshness burn-rate alerts (lag SLO).                |

`ScoutOffWebhookDLQGrowing`, `ScoutOffTierDivergence`, `ScoutOffStuckPins` and
`ScoutOffNotReady` are **not** superseded — they detect conditions that are not
captured by an SLO and must stay enabled.

**Grafana dashboard:** the chart ships a Grafana dashboard
(`helm/scout-off/dashboards/*.json`) and, when
`metrics.grafanaDashboard.enabled=true`, a ConfigMap labelled
`grafana_dashboard: "1"` so the Grafana sidecar imports it automatically. The
dashboard shows error-budget remaining, burn rate per SLO and the recording
rule series. Import it manually via *Dashboards → Import* if you do not run the
sidecar.

**Validating rule changes:** `promtool check rules` and `promtool test rules`
run in CI against the rendered chart output and the unit-test file under
`helm/scout-off/tests/`. Run them locally before opening a PR:

```bash
helm template scout-off helm/scout-off \
  --set metrics.prometheusRule.enabled=true \
  --set metrics.prometheusRule.sloAlerts.enabled=true \
  | promtool check rules /dev/stdin
promtool test rules helm/scout-off/tests/prometheusrule_test.yaml
```

**Metrics authentication:** if `/metrics` is protected by a bearer token,
create the token Secret in the release namespace and set
`metrics.serviceMonitor.bearerTokenSecret.name` / `.key`. Without it the
ServiceMonitor's scrapes return `401` and no alerts can fire.

## Incident → action

| Incident                  | Symptoms                                                                                                                          | Diagnosis                                                                                                                  | Action                                                                                                                                                                                                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Indexer stalled**       | `indexer_ledger_lag` climbing; `player_registered`/`milestone_approved` events missing from the API; webhooks/SSE quiet           | `GET /metrics` → `indexer_ledger_lag`; `GET /health` → `healthStatus.stellar`                                              | If Stellar RPC is down, fix RPC first (below). If RPC is fine, check the indexer log for poll errors, then [replay](#targeted-replay-vs-full-reindex) from where it stopped.                                                                                                                      |
| **Tiers wrong**           | A player's tier (0–3) doesn't match their approved milestones; scouts report stale tiers                                          | Compare `GET /api/players/:playerId/milestones` against the tier thresholds in [docs/tier-promotion.md](tier-promotion.md) | The tier is derived from `milestone_approved` events — if events were indexed twice or never, run a [targeted replay](#targeted-replay-vs-full-reindex) over the range containing the approvals, then verify with the player endpoint. Cache may also be stale (see [cache flush](#cache-flush)). |
| **Webhooks not arriving** | Subscriber gets nothing; `webhook_delivery_total` flat or erroring                                                                | `GET /api/admin/webhooks/dead-letters` — see [Draining the dead-letter queue](#draining-the-dead-letter-queue)             | Requeue the affected deliveries. If they fail again, check the subscriber (docs/webhooks.md) — a permanently broken subscriber should be fixed or removed, not replayed forever.                                                                                                                  |
| **RPC down**              | `/health` → `healthStatus.stellar: error`; `/ready` → `stellar: unavailable`; `soroban_rpc_duration_seconds` spiking then failing | Check the circuit breaker (below) and the RPC provider status page                                                         | Fix/replace `SOROBAN_RPC_URL`. The circuit breaker opens after 3 consecutive failures and recovers automatically after its 10 s reset window — no manual reset needed. Once RPC is back, watch `indexer_ledger_lag` and [replay](#targeted-replay-vs-full-reindex) if the gap grew large.         |
| **IPFS down**             | `/ready` → `ipfs: unavailable`; player registration/milestone uploads fail                                                        | Check `PINATA_API_KEY`/`PINATA_SECRET`, Pinata status                                                                      | Restore Pinata credentials/connectivity. Reads degrade to DB/cache; nothing to replay — uploads retry when it recovers.                                                                                                                                                                           |
| **DB slow / locked**      | `db_query_duration_seconds` p95 climbing; `SLOW_QUERY_THRESHOLD_MS` (default 50) warnings in logs; `/ready` → `db: unavailable`   | `GET /health` → `healthStatus.db`; check slow-query logs; check SQLite lock contention or Postgres pool                    | SQLite: `VACUUM`/WAL settings, stop long `GET /api/admin/events/export` runs during peak. Postgres: see [docs/postgres-migration.md](postgres-migration.md). The cache absorbs read load — confirm `REDIS_URL` is set and cache metrics show hits.                                                |

## Targeted replay vs full reindex

There are three ways to re-fetch events. Choose by how much history you need:

| Tool                                          | Scope                                                                                        | When to use                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `POST /api/admin/reindex`                     | Arbitrary `[fromLedger, toLedger]` range (≤ 10 000 ledgers), background job with live status | Most precise: replay the exact range where events were missed or corrupted. |
| `POST /api/admin/indexer/reindex`             | Resets stored `last_ledger` to `fromLedger`; the normal poll loop replays from there onward  | "From here to the tip" — e.g. after an RPC outage.                          |
| `npm run backfill -- --backfill <fromLedger>` | CLI equivalent of the above (operates on `dist/`, so run `npm run build` first)              | When you have shell access and no admin token handy.                        |

### Full reindex (background job)

```bash
curl -X POST http://localhost:4000/api/admin/reindex \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H "Content-Type: application/json" \
  -d '{"fromLedger": 4500000, "toLedger": 4520000}'
```

Expected: `202 { "success": true, "data": { "fromLedger": ..., "toLedger": ..., "status": "running" } }`.
`409` means a job is already running; `422` means the range exceeds 10 000
ledgers or `fromLedger >= toLedger`.

Poll progress:

```bash
curl -H "Authorization: Bearer $ADMIN_JWT" http://localhost:4000/api/admin/reindex/status
```

Expected:

```json
{
  "success": true,
  "data": {
    "status": "running",
    "from_ledger": 4500000,
    "to_ledger": 4520000,
    "ledgers_processed": 1234,
    "ledgers_total": 20001,
    "events_inserted": 87,
    "started_at": "2026-08-01T12:00:00.000Z",
    "completed_at": null,
    "error_message": null
  }
}
```

`status` is one of `idle | running | complete | error`. Events are inserted with
`INSERT OR IGNORE` and deduplicated on `tx_hash`, so replaying a range that was
already indexed is safe — duplicates are silently skipped. The job logs
`reindex_started` / `reindex_completed` / `reindex_error` audit entries
(`GET /api/admin/audit`). On completion the indexer resumes from
`toLedger + 1` automatically.

### Targeted replay (reset last_ledger)

```bash
curl -X POST http://localhost:4000/api/admin/indexer/reindex \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H "Content-Type: application/json" \
  -d '{"fromLedger": 4520000}'
```

Expected: `200 { "success": true, "data": { "fromLedger": 4520000, "previous": 4520031 } }` —
the next 5 s poll re-fetches from ledger 4520000. CLI equivalent:

```bash
npm run build   # backfill runs from dist/
node scripts/backfill.js --backfill 4520000
```

> **Tip:** for "tiers wrong", replaying the range containing the affected
> player's `milestone_approved` transactions is enough — the indexer recomputes
> tiers from the (deduplicated) approval count on every poll. A full reindex
> from genesis is almost never needed.

### Re-applying parked `scout_subscribed` events (#2033)

Before #2033, `scout_subscribed` events were decoded with an empty payload and
parked as `unknown_type`, so event-derived subscription state was never
written. After upgrading, existing parked/ingested rows must be re-applied so
the `subscriptions` projection converges with the chain:

1. Confirm the fix is deployed (the decoder now maps the tuple to
   `{ scout, tier, duration_ledgers, expiry_ledger }` and the indexer stores
   both `expiry_ledger` and the converted Unix `subscription_expiry`).
2. Replay the ledger range covering the affected subscriptions with a
   [targeted replay](#targeted-replay-vs-full-reindex) or the background reindex
   job. Replayed events are deduplicated on `tx_hash`, so re-running is safe.
3. Verify a known subscriber now reports an active subscription via the
   subscription status endpoint and that the dashboard/trial-offer gating agree.

The ledger→timestamp conversion uses
`ledgerCloseTime + (expiry_ledger - event.ledger) * averageLedgerSeconds`,
where the average comes from config (default 5 s) or recent ledger timestamps.
No consumer reads `payload.subscription_expiry` from raw events anymore.

## Draining the dead-letter queue

Webhook deliveries that exhaust their retries land in the dead-letter queue
(`webhook_dead_letters`). Watch `scout_off_webhook_dead_letters_total` on
`/metrics` and the critical log `webhook_dead_letter_threshold_crossed` (see
[docs/webhooks.md](webhooks.md#alerting-and-metrics-1131)) — the log line names
the top culprit subscriptions.
(see [docs/webhooks.md](webhooks.md) for delivery/retry mechanics).

```bash
# 1. See what's stuck
curl -H "Authorization: Bearer $ADMIN_JWT" \
  "http://localhost:4000/api/admin/webhooks/dead-letters?page=1&pageSize=20"

# 2. Requeue one delivery (re-signs with the subscriber's current secret)
curl -X POST -H "Authorization: Bearer $ADMIN_JWT" \
  http://localhost:4000/api/admin/webhooks/dead-letters/42/requeue
```

Expected: `200 { "success": true, "message": "...", "data": { "id": 42, "status": "replayed" } }`.
`409` = already replayed; `502` = delivery failed again (the row stays
`pending`, check the subscriber). The legacy alias
`POST /api/admin/webhooks/:id/replay` does the same thing.

Housekeeping:

```bash
# Purge all dead letters older than 7 days (default; tune with ?olderThanDays=)
curl -X DELETE -H "Authorization: Bearer $ADMIN_JWT" \
  "http://localhost:4000/api/admin/webhooks/dead-letters"

# Purge a single row
curl -X DELETE -H "Authorization: Bearer $ADMIN_JWT" \
  http://localhost:4000/api/admin/webhooks/dead-letters/42
```

**Runbook rule:** requeue when the subscriber was briefly down; purge when the
subscriber is gone. A dead queue that keeps refilling is a subscriber bug, not
a delivery bug.

## Cache flush

The player/milestone search cache invalidates **automatically**: the indexer
calls `invalidatePlayerCache()` after every `player_registered` /
`milestone_approved` batch, which clears all `players:list:*` entries (and the
single `players:<id>` entry when known). In Redis deployments the invalidation
is fanned out to every instance over the `invalidate:players` pub/sub channel,
so one instance's indexer clears the others' caches too.

There is **no manual cache-flush endpoint today**. When you need to force a
flush anyway:

1. **Restart the backend** — in-memory caches start empty. On a multi-instance
   deployment restart instances one at a time behind the load balancer.
2. **Or wait for the TTL** — entries expire after `PLAYER_CACHE_TTL_MS`
   (default `60000` ms).

Stale single-player entries are only ever invalidated by id, never by wildcard,
so a wrong tier after a replay usually means the replay didn't cover the
approval (re-check `GET /api/admin/reindex/status`) rather than a stuck cache.

## Circuit-breaker state

Outbound Soroban RPC calls run through a circuit breaker
(`src/utils/circuitBreaker.ts`):

- **State:** `CLOSED` (normal) → `OPEN` after 3 consecutive failures →
  `HALF_OPEN` after the 10 s reset window (a probe request then decides).
- While `OPEN`, calls fail fast with `ServiceUnavailable: Circuit breaker is OPEN`
  instead of hanging on a dead RPC.

Check it:

```bash
curl -s http://localhost:4000/ready | jq '.services.stellar'
# "unavailable" ⇒ OPEN/HALF_OPEN — RPC is failing and being probed
```

There is **no manual reset endpoint** — the breaker resets itself after its
reset timeout and closes again on the first success. If RPC has been down for a
while, `GET /health` shows `stellar: error`; fix the RPC and the breaker heals
itself. (Retries: up to 3 attempts with exponential backoff + jitter, base
1000 ms; 408/429/network/5xx are retryable, other 4xx fail fast.)

## Pause / unpause procedure

The contract has a pause/unpause circuit breaker for emergencies:

```bash
curl -X POST -H "Authorization: Bearer $ADMIN_JWT" \
  http://localhost:4000/api/admin/contract/pause
# → 202 { "success": true, "message": "...", "transactionId": "..." }

# ... resolve the incident ...

curl -X POST -H "Authorization: Bearer $ADMIN_JWT" \
  http://localhost:4000/api/admin/contract/unpause
# → 202 { "success": true, "message": "...", "transactionId": "..." }
```

> **Note:** these endpoints currently **simulate** the pause — no real on-chain
> transaction is issued (see the route JSDoc in `src/routes/admin.ts`). While
> "paused", on-chain calls from the backend that hit the contract's
> paused-state guard return error code 10 (`ContractPaused`). Re-run the
> health checks after unpausing and watch `indexer_ledger_lag` for a few polls.

## SQLite deployments in Kubernetes (#2021)

The Helm chart defaults to `env.DB_DRIVER: sqlite`, which means the database is
a single file on a volume that **only one pod may open at a time**. The chart
enforces this by construction:

- `strategy.type` is rendered as `Recreate` for SQLite regardless of the
  `strategy` values in `values.yaml` (Postgres keeps `RollingUpdate`/HPA).
- `helm template`/`helm install` **fails** if `replicaCount > 1` or
  `hpa.enabled` is true while `env.DB_DRIVER` is `sqlite`.
- `persistence.enabled` defaults to `true` for SQLite and templates a PVC
  (`persistence.size`, `persistence.storageClass`, `persistence.accessModes`).
  Set `dataVolume.persistentVolumeClaim` to reuse an existing claim instead.

### Inspecting the PVC

```bash
# Which claim does the release use?
kubectl get deploy -l app.kubernetes.io/instance=<release> \
  -o jsonpath='{.items[0].spec.template.spec.volumes[?(@.name=="data")].persistentVolumeClaim.claimName}{"\n"}'

# Claim status, capacity and storage class
kubectl get pvc -l app.kubernetes.io/instance=<release>

# Confirm the pod actually mounted it (not an emptyDir)
kubectl describe pod -l app.kubernetes.io/instance=<release> | grep -A3 'Mounts:'
```

A `Pending` PVC usually means the `storageClass` does not exist or the cluster
has no dynamic provisioner; check `kubectl describe pvc <name>` events. A
`ReadWriteOnce` claim is fine — `Recreate` guarantees the old pod releases it
before the new one starts.

### Persistence disabled — data loss warning

If `persistence.enabled=false` and no existing claim is supplied, the chart
falls back to an `emptyDir` and `NOTES.txt` prints a prominent warning. Every
pod restart, reschedule or upgrade **silently discards the SQLite database**
(players, milestones, indexed events, audit log). Only use this for throwaway
test environments. To recover from an accidental `emptyDir` deployment, the
data is gone — re-index from `INDEXER_BACKFILL_FROM_LEDGER` and re-run
migrations; there is nothing to restore from the volume.

### Upgrades under `Recreate`

With `Recreate`, `helm upgrade` terminates the existing pod completely before
creating the new one, so there is a short window where the API is unavailable
(typically the image pull + startup time). Expect:

- `/ready` returns `503` (or connection refused) during the gap — this is
  normal, not an incident.
- The indexer resumes from its stored `last_ledger`; no events are lost, but
  `indexer_ledger_lag` may spike briefly and then drain.
- Do **not** override the strategy back to `RollingUpdate` for SQLite: two pods
  would open the same file and the indexer would run concurrently, corrupting
  state. If you need zero-downtime upgrades, migrate to Postgres first.

### Migrating to Postgres when scaling

SQLite cannot serve more than one replica. When you need `replicaCount > 1`,
an HPA, or zero-downtime rollouts:

1. Provision Postgres and follow [docs/postgres-migration.md](postgres-migration.md)
   to copy the data (stop the SQLite pod first so the file is quiescent).
2. Set `env.DB_DRIVER: postgres` and the connection settings in your values
   file, then `helm upgrade`. The chart now renders `RollingUpdate` and allows
   `hpa.enabled: true`.
3. Scale: `helm upgrade <release> . --set replicaCount=3` (or enable the HPA).
4. Keep the old PVC until you have verified the Postgres deployment; delete it
   afterwards.

### Contract pause state tracking (#2032)

The backend tracks each contract's paused state in the `contract_state` table
(`contract_id`, `paused`, `changed_ledger`, `changed_at`). The state is derived
from the on-chain `pause` event, so a pause issued by another operator, a
multisig or another backend instance is picked up within one indexer poll
interval — no admin call required.

- **Startup seeding:** on boot the backend simulates a read of each contract to
  seed `contract_state`, so a fresh database is correct before any event
  arrives.
- **Fail-fast writes:** write paths (subscribe, unlock, milestone
  submit/approve, player register/profile update, token buy, fee withdrawal)
  check the cached state and return `503` with error code `CONTRACT_PAUSED` and
  a `Retry-After` header instead of submitting a transaction. Reads continue to
  work.
- **Observability:** `GET /api/health/dependencies` and
  `GET /api/admin/contract/state` expose the cached state; the gauge
  `scout_off_contract_paused{contract}` is `1` while paused. SSE and webhook
  consumers receive `contract_paused` / `contract_unpaused` events.
- **Admin endpoints:** pause/unpause update `contract_state` optimistically and
  are confirmed by the `pause` event on the next poll.

To inspect or correct the cached state:

```bash
curl -s -H "Authorization: Bearer $ADMIN_JWT" \
  http://localhost:4000/api/admin/contract/state | jq
curl -s http://localhost:4000/metrics | grep scout_off_contract_paused
```

If the cached state disagrees with the chain, [replay](#targeted-replay-vs-full-reindex)
the ledger range containing the `pause` event; the event re-applies the correct
state. See [docs/contract-errors.md](contract-errors.md) and
[docs/events.md](events.md) for the error code and event payloads.

## Post-incident checklist

1. `GET /ready` — all of `db`, `ipfs`, `stellar` OK.
2. `GET /metrics` — `indexer_ledger_lag` near 0 and stable.
3. Spot-check affected entities via the API (tier, milestones, webhooks).
4. If you used the runbook to fix something the docs didn't predict, update
   this file — and add any new doc to [docs/README.md](README.md).

## Tier divergence alert (#1132)

**Symptom:** `scout_off_tier_divergence_total` in `GET /metrics` is non-zero or
growing. Scouts may see stale progress tiers for one or more players.

**Cause:** The indexer missed one or more `milestone_approved` events. The
off-chain derived tier (from the `milestone_approved` event count) no longer
matches the stored `progress_level`.

**Diagnosis:**

```bash
# 1. Check the current mismatch count
curl -s http://localhost:4000/metrics | grep scout_off_tier_divergence

# 2. Find which players are affected in the structured logs
# Look for entries with msg "tier-divergence mismatch detected"
# Each entry contains: player_id, onchain (stored), derived, approved_milestone_count
```

**Resolution:**

Run a full reindex to replay events from the last known-good ledger:

```bash
# Reset the indexer to replay from a safe ledger (e.g. 1000 ledgers back)
INDEXER_BACKFILL_FROM_LEDGER=<safe_ledger> npm start
# or trigger via the admin endpoint:
curl -X POST http://localhost:4000/api/admin/reindex \
  -H "Authorization: Bearer <ADMIN_JWT>"
```

After reindexing completes, `scout_off_tier_divergence_total` should stop
growing and the next reconciliation pass (every `TIER_DIVERGENCE_INTERVAL_MS`,
default 5 min) should log zero mismatches.

**Configuration:**

| Variable                      | Default          | Description                              |
| ----------------------------- | ---------------- | ---------------------------------------- |
| `TIER_DIVERGENCE_INTERVAL_MS` | `300000` (5 min) | How often to run the reconciliation pass |
| `TIER_DIVERGENCE_SAMPLE_SIZE` | `100`            | Max players sampled per pass             |

## Circuit breaker tuning

The backend maintains circuit breakers to fail fast when downstream dependencies degrade:

| Variable                            | Default        | Unit  | Effect                                                             |
| ----------------------------------- | -------------- | ----- | ------------------------------------------------------------------ |
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | `5`            | count | Consecutive failures before generic circuit breaker trips open     |
| `CIRCUIT_BREAKER_RESET_TIMEOUT_MS`  | `30000` (30 s) | ms    | Cooldown duration before generic breaker tests dependency recovery |
| `IPFS_BREAKER_FAILURE_THRESHOLD`    | `5`            | count | Consecutive failures before Pinata IPFS circuit breaker trips open |
| `IPFS_BREAKER_RESET_TIMEOUT_MS`     | `30000` (30 s) | ms    | Cooldown duration before IPFS breaker tests Pinata recovery        |

When open, calls fail immediately with `CircuitBreakerOpenError` rather than consuming sockets while waiting on network timeouts. See [docs/degradation-contracts.md](degradation-contracts.md#circuit-breakers) for degradation contracts and behavior under failure.

All four values are parsed and validated once in `src/config.ts` (under
`config.circuitBreaker.default` and `config.circuitBreaker.ipfs`) and passed
into the breaker constructors (#1564). An invalid value — a threshold below 1
or a reset timeout below 1000 ms — aborts startup with a clear error instead of
silently disabling the breaker. The utilities themselves read no environment
variables.

## Indexer poll interval (#1568)

The contract-event indexer polls Soroban RPC on a schedule driven by
`INDEXER_POLL_INTERVAL_MS`. The default (5000 ms) matches Stellar's ledger
close time: polling faster than that usually returns the same ledger again and
only spends RPC quota.

| Variable                   | Default | Range              | Effect                                         |
| -------------------------- | ------- | ------------------ | ---------------------------------------------- |
| `INDEXER_POLL_INTERVAL_MS` | `5000`  | `1000`–`300000` ms | How often the indexer asks RPC for new ledgers |

Guidance:

- **Testnet / staging:** raise it (e.g. `15000`–`30000`) to cut RPC usage and
  cost; a few extra seconds of indexing lag is harmless there.
- **Production:** leave it at `5000`. Larger values increase `indexer_ledger_lag`
  and the delay before events reach webhooks/SSE clients.
- **Local sandbox / tests:** a smaller value speeds up end-to-end feedback, but
  never below `1000`, which the config rejects at startup.

This interval is separate from `INDEXER_BACKFILL_FROM_LEDGER` (replay start
ledger) and from the reindex batching knobs (`REINDEX_*`), which control how
much work each poll performs rather than how often it runs.

## Graceful shutdown (#1315)

The server implements a deadline-driven drain sequence on `SIGTERM`/`SIGINT`
(implementation: `src/shutdown.ts`, tests: `tests/shutdown.test.ts`):

1. Flip draining flag → `/ready` and `/health/readiness` return `503` immediately (liveness stays `200`). Responses sent from now on carry `Connection: close` so keep-alive clients stop reusing the socket.
2. Optional pre-stop delay (`SHUTDOWN_PRESTOP_DELAY_MS`, default `0`) so load balancers observe the `503` before traffic stops.
3. Stop all background schedulers (indexer poll, IPFS retry/reconcile, tier-divergence check).
4. Await in-flight job executions (bounded by `SHUTDOWN_JOB_DRAIN_MS`, default 30 % of the budget). Jobs still running at the deadline are abandoned so cleanup can proceed.
5. Drain SSE sessions — sends `event: session_ended\ndata: {"reason":"server_shutdown"}` to every connected client.
6. `server.close()` + `closeIdleConnections()` — stops accepting new HTTP connections.
7. Wait for in-flight HTTP requests (tracked per request, including slow exports and streams) up to `SHUTDOWN_REQUEST_DRAIN_MS` (default 50 % of the budget).
8. `server.closeAllConnections()` — force-closes whatever is still connected. A slow `GET /admin/events/export` therefore can no longer hold the process open.
9. Close Redis, database and tracing SDK inside the reserved `SHUTDOWN_CLEANUP_RESERVE_MS` slice (default 2 s). This always runs, even when steps 4–8 hit their deadline.
10. Exit `0`; exit `1` only if a cleanup step threw or exceeded its budget.

**Configuration:**

| Variable                      | Default                  | Description                                                                                             |
| ----------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------- |
| `SHUTDOWN_TIMEOUT_MS`         | `10000`                  | Overall shutdown budget. Every wait below is clamped to it.                                             |
| `SHUTDOWN_PRESTOP_DELAY_MS`   | `0`                      | Pre-stop sleep to let load balancers observe the `503` before traffic stops.                            |
| `SHUTDOWN_REQUEST_DRAIN_MS`   | 50 % of timeout (`5000`) | How long in-flight requests may finish before connections are force-closed.                             |
| `SHUTDOWN_JOB_DRAIN_MS`       | 30 % of timeout (`3000`) | How long in-flight background jobs may finish before they are abandoned.                                |
| `SHUTDOWN_CLEANUP_RESERVE_MS` | `2000`                   | Slice at the end of the budget reserved for Redis, DB and tracing cleanup (clamped to half the budget). |

**Kubernetes alignment:**

Set `terminationGracePeriodSeconds` greater than `SHUTDOWN_TIMEOUT_MS / 1000 + preStopSleepSeconds + 5` (the extra seconds cover OS signal delivery and container runtime overhead). The Helm chart exposes this as `terminationGracePeriodSeconds` (default `30`) and `preStopSleepSeconds` (default `0`):

```yaml
terminationGracePeriodSeconds: 30
preStopSleepSeconds: 5
```

With the app defaults, the container finishes draining in at most 10 s and the 30 s grace period leaves ample room for the preStop hook and SIGKILL escalation. Do not set `terminationGracePeriodSeconds` below `SHUTDOWN_TIMEOUT_MS / 1000`: Kubernetes would SIGKILL the pod mid-cleanup.

**Expected log sequence on clean shutdown:**

```
Received SIGTERM, starting graceful shutdown...
[shutdown] waiting for 1 in-flight job(s)...
[sse] draining 3 session(s) for shutdown
[shutdown] 2 request(s) still in flight after 5000ms, force-closing connections
[shutdown] HTTP server closed
[shutdown] redis cleanup complete
[shutdown] database cleanup complete
[shutdown] tracing cleanup complete
Graceful shutdown complete in 5031ms
```

The watchdog line (`Graceful shutdown watchdog fired ... forcing exit`) should never appear: it only fires if a native dependency hangs past `SHUTDOWN_TIMEOUT_MS + 1s`. If it does, the pod exited without closing Redis/DB — investigate the hanging dependency.

Exit code `0` confirms clean drain. Exit code `1` with `cleanup failure(s)` means Redis, the database or tracing failed to close within the reserved slice — check the preceding `[shutdown]` log lines; the request drain itself never causes a non-zero exit.

## Configurable retention (#1506)

Retention starts after DB migrations and is disabled by default. Before enabling
it, inspect `GET /api/admin/retention/dry-run` with an admin bearer token. This
read-only endpoint returns candidate counts, zero deleted rows and zero batches;
it creates no archives and changes no retention metrics. Audit candidate counts
may exceed the next removable prefix when a recent row blocks older backdated
entries. A sweep never skips a blocking audit entry.

Default policy durations: profile views 180 days (daily rollup), webhook delivery
history 30 days, security events 90 days, unclaimed dead letters 90 days, indexed
events 365 days, audit records 365 days (archive + checkpoint). Idempotency and
completed/failed export jobs expire at their stored deadline. Indexed role events
are exempt because `/api/admin/introspect` derives membership from their history.
Unknown tables/columns, invalid strategies, duplicate policies and non-integer
or negative days are rejected at startup. Profile/audit retention must be at
least one day. Null timestamps are retained for operator investigation.

Environment settings:

| Variable                   | Default                 | Purpose                                                                          |
| -------------------------- | ----------------------- | -------------------------------------------------------------------------------- |
| `RETENTION_ENABLED`        | `false`                 | Enable scheduled sweeps                                                          |
| `RETENTION_INTERVAL_MS`    | `86400000`              | Delay before first and between completed sweeps                                  |
| `RETENTION_BATCH_SIZE`     | `1000`                  | Maximum rows per mutation transaction, 1–1000                                    |
| `RETENTION_PAUSE_MS`       | `100`                   | Yield between batches, 1–60000 ms                                                |
| `RETENTION_MAX_BATCHES`    | `100`                   | Per-table budget per sweep                                                       |
| `RETENTION_ARCHIVE_DIR`    | `./data/audit-archives` | Durable restricted audit archive volume                                          |
| `RETENTION_CHECKPOINT_KEY` | unset                   | Independent 32-byte hex HMAC signing key; required when enabling audit retention |
| `DATA_EXPORT_ARCHIVE_DIR`  | `./data/exports`        | Only root within which export files can be deleted                               |
| `RETENTION_POLICIES`       | defaults above          | JSON array replacing all policies; `[]` disables all table policies              |

For example, retain only webhook history and roll up profile views:

```json
[
  { "table": "webhook_deliveries", "column": "created_at", "days": 30, "strategy": "delete" },
  {
    "table": "profile_views",
    "column": "viewed_at",
    "days": 180,
    "strategy": "aggregate-then-delete"
  }
]
```

Set `RETENTION_ENABLED=true` after reviewing the dry run and backing up the DB.
Use a secret manager for `RETENTION_CHECKPOINT_KEY`; it must be identical across
replicas. Store audit archives on persistent storage available to every replica
that verifies the chain. On Unix new directories/files use 0700/0600; provision
equivalent restricted ACLs on Windows. Backup the archives, database checkpoints
and signing key together. Key rotation requires re-signing checkpoints under a
controlled migration; removing/replacing the key immediately invalidates old
checkpoints. Do not reuse a JWT or webhook secret as the checkpoint key.

Sweeps do not overlap in-process; transaction/advisory locks serialize mutation
batches across replicas. PostgreSQL batches lock candidate rows. Audit archive
I/O happens before the mutation transaction, which rechecks the exact prefix
and previous checkpoint to avoid deleting a prefix changed by another replica.
A crash before commit may leave an unreferenced archive; identify these by
comparing filenames to `audit_checkpoints` and retain them for investigation
before manual cleanup. A committed archive must never be removed while its
checkpoint is needed. The verifier checks the latest archive and live suffix;
for a historical compliance audit also verify every retained archive digest and
replay its rows in checkpoint order, including previous-hash links.

`scout_off_retention_rows_deleted_total{table}` counts successful deletions since
process start, and `scout_off_retention_last_run_timestamp_seconds{table}` records
the last successful sweep. A bounded sweep can leave a backlog; monitor these
alongside dry-run candidate counts and tune batch budget, pause or schedule.
The scheduler logs and surfaces failures without pruning unarchived audit rows.
Graceful shutdown stops the timer, lets the current batch finish, and drains
retention before closing the DB. Restore a failed export cleanup's job metadata
only if its archive still exists; expired files removed before a transaction
rollback may already be gone. See [data privacy](data-privacy.md) for erasure,
rollup identity and archive handling.
