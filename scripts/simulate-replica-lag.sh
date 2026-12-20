#!/usr/bin/env bash
# --- USAGE START ---
# simulate-replica-lag.sh — Helper for exercising read-replica lag detection
# and primary failover against the local `docker compose --profile replica`
# PostgreSQL streaming replica stack (#2076).
#
# Subcommands:
#   pause    Pause WAL replay on `postgres-replica` (`SELECT pg_wal_replay_pause()`)
#            and advance WAL on `postgres-primary` so replication lag grows.
#   resume   Resume WAL replay on `postgres-replica` (`SELECT pg_wal_replay_resume()`).
#   advance  Force a small write / WAL switch on `postgres-primary` so lag
#            accumulates visibly while replay is paused.
#   status   Show primary `pg_stat_replication`, replica recovery/pause/lag
#            metrics, and optionally query the backend readiness endpoint.
#
# Usage:
#   bash scripts/simulate-replica-lag.sh pause
#   bash scripts/simulate-replica-lag.sh status
#   bash scripts/simulate-replica-lag.sh resume
# --- USAGE END ---

set -euo pipefail

PRIMARY_CONTAINER="${PRIMARY_CONTAINER:-scout-off-postgres-primary}"
REPLICA_CONTAINER="${REPLICA_CONTAINER:-scout-off-postgres-replica}"
PG_USER="${POSTGRES_USER:-scout_user}"
PG_DB="${POSTGRES_DB:-scout_off}"
BACKEND_HEALTH_URL="${BACKEND_HEALTH_URL:-http://localhost:${REPLICA_BACKEND_PORT:-4001}/health/readiness}"

usage() {
  echo "Usage: bash scripts/simulate-replica-lag.sh <pause|resume|advance|status>" >&2
  exit 1
}

psql_primary() {
  docker exec -i "${PRIMARY_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -v ON_ERROR_STOP=1 -c "$1"
}

psql_replica() {
  docker exec -i "${REPLICA_CONTAINER}" psql -U "${PG_USER}" -d "${PG_DB}" -v ON_ERROR_STOP=1 -c "$1"
}

cmd="${1:-}"
case "${cmd}" in
  pause)
    echo "[replica-lag] Pausing WAL replay on ${REPLICA_CONTAINER}..."
    psql_replica "SELECT pg_wal_replay_pause();"
    echo "[replica-lag] Generating WAL activity on ${PRIMARY_CONTAINER} so lag advances..."
    psql_primary "SELECT pg_switch_wal();" >/dev/null
    psql_replica "SELECT pg_is_in_recovery() AS is_standby, pg_is_wal_replay_paused() AS replay_paused, EXTRACT(EPOCH FROM (clock_timestamp() - pg_last_xact_replay_timestamp())) AS lag_seconds;"
    echo "[replica-lag] WAL replay paused. After DATABASE_REPLICA_MAX_LAG_SECONDS (default 5s), the backend probe marks the replica unhealthy and falls back to primary."
    ;;
  resume)
    echo "[replica-lag] Resuming WAL replay on ${REPLICA_CONTAINER}..."
    psql_replica "SELECT pg_wal_replay_resume();"
    psql_replica "SELECT pg_is_in_recovery() AS is_standby, pg_is_wal_replay_paused() AS replay_paused, EXTRACT(EPOCH FROM (clock_timestamp() - pg_last_xact_replay_timestamp())) AS lag_seconds;"
    echo "[replica-lag] WAL replay resumed."
    ;;
  advance)
    echo "[replica-lag] Creating a lightweight WAL switch on ${PRIMARY_CONTAINER}..."
    psql_primary "CREATE TEMP TABLE IF NOT EXISTS _lag_probe(ts timestamptz); INSERT INTO _lag_probe VALUES (now()); SELECT pg_switch_wal();"
    ;;
  status)
    echo "=== Primary replication state (${PRIMARY_CONTAINER}) ==="
    psql_primary "SELECT application_name, state, sync_state, sent_lsn, write_lsn, flush_lsn, replay_lsn, replay_lag FROM pg_stat_replication;"
    echo ""
    echo "=== Replica recovery & lag (${REPLICA_CONTAINER}) ==="
    psql_replica "SELECT pg_is_in_recovery() AS is_standby, pg_is_wal_replay_paused() AS replay_paused, pg_last_xact_replay_timestamp() AS last_replay_at, EXTRACT(EPOCH FROM (clock_timestamp() - pg_last_xact_replay_timestamp())) AS lag_seconds;"
    if command -v curl >/dev/null 2>&1; then
      echo ""
      echo "=== Backend readiness (${BACKEND_HEALTH_URL}) ==="
      curl -sS "${BACKEND_HEALTH_URL}" || echo "(backend not reachable at ${BACKEND_HEALTH_URL})"
      echo ""
    fi
    ;;
  *)
    usage
    ;;
esac
