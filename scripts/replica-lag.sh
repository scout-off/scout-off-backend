#!/usr/bin/env bash
#
# replica-lag.sh — simulate and inspect replication lag on the local
# Postgres streaming replica started by `docker compose --profile replica`.
#
# Usage:
#   scripts/replica-lag.sh pause  [service]
#   scripts/replica-lag.sh resume [service]
#   scripts/replica-lag.sh status [service]
#
# `service` defaults to `postgres-replica`.
#
# Commands:
#   pause   Pause WAL replay on the replica (SELECT pg_wal_replay_pause()).
#           The replica stops applying changes from the primary, so the
#           backend's lag detection should mark it unhealthy.
#   resume  Resume WAL replay on the replica (SELECT pg_wal_replay_resume()).
#   status  Report whether the node is in recovery and the current replay lag.
#
# Environment:
#   COMPOSE_PROFILE  Compose profile to use (default: replica)
#   PGUSER           Database user for psql (default: scout_user)
#   PGDATABASE       Database name for psql (default: scout_off)

set -euo pipefail

PROFILE="${COMPOSE_PROFILE:-replica}"
PGUSER="${PGUSER:-scout_user}"
PGDATABASE="${PGDATABASE:-scout_off}"
DEFAULT_SERVICE="postgres-replica"

usage() {
  cat <<EOF
Usage: $(basename "$0") <command> [service]

Commands:
  pause   Pause WAL replay on the replica to simulate replication lag.
  resume  Resume WAL replay on the replica.
  status  Show recovery state and current replay lag.

Arguments:
  service  Compose service name of the replica (default: ${DEFAULT_SERVICE})

Environment:
  COMPOSE_PROFILE  Compose profile to use (default: ${PROFILE})
  PGUSER           Database user for psql (default: ${PGUSER})
  PGDATABASE       Database name for psql (default: ${PGDATABASE})

Examples:
  $(basename "$0") pause
  $(basename "$0") resume
  $(basename "$0") status
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

require_docker() {
  command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH"
  docker compose version >/dev/null 2>&1 || die "docker compose (v2) is required"
}

# Ensure the target replica container is running before exec'ing into it.
ensure_service_running() {
  local service="$1"
  local container_id state

  container_id="$(docker compose --profile "$PROFILE" ps -q "$service" 2>/dev/null || true)"
  if [[ -z "$container_id" ]]; then
    die "service '${service}' is not created. Start it with: docker compose --profile ${PROFILE} up -d"
  fi

  state="$(docker inspect -f '{{.State.Status}}' "$container_id" 2>/dev/null || true)"
  if [[ "$state" != "running" ]]; then
    die "service '${service}' is not running (state: ${state:-unknown}). Start it with: docker compose --profile ${PROFILE} up -d"
  fi
}

run_psql() {
  local service="$1"
  shift
  docker compose --profile "$PROFILE" exec -T "$service" \
    psql -U "$PGUSER" -d "$PGDATABASE" -v ON_ERROR_STOP=1 -X -q "$@"
}

cmd_pause() {
  local service="$1"
  ensure_service_running "$service"
  echo "Pausing WAL replay on '${service}'..."
  run_psql "$service" -c "SELECT pg_wal_replay_pause();"
  echo "WAL replay paused. The replica will now fall behind the primary."
  echo "Check the backend health endpoint to confirm the replica is marked unhealthy."
}

cmd_resume() {
  local service="$1"
  ensure_service_running "$service"
  echo "Resuming WAL replay on '${service}'..."
  run_psql "$service" -c "SELECT pg_wal_replay_resume();"
  echo "WAL replay resumed. The replica should catch up shortly."
}

cmd_status() {
  local service="$1"
  ensure_service_running "$service"
  echo "Replica status for '${service}':"
  run_psql "$service" -c "SELECT pg_is_in_recovery() AS in_recovery;"
  run_psql "$service" -c "SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_receive_lsn() ELSE pg_current_wal_lsn() END AS receive_lsn, CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE NULL END AS replay_lsn;"
  run_psql "$service" -c "SELECT CASE WHEN pg_is_in_recovery() THEN COALESCE(pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()), 0) ELSE 0 END AS replay_lag_bytes;"
  run_psql "$service" -c "SELECT pg_is_wal_replay_paused() AS replay_paused;"
}

main() {
  if [[ $# -lt 1 || "$1" == "-h" || "$1" == "--help" ]]; then
    usage
    [[ $# -lt 1 ]] && exit 1 || exit 0
  fi

  local command="$1"
  local service="${2:-$DEFAULT_SERVICE}"

  require_docker

  case "$command" in
    pause)  cmd_pause "$service" ;;
    resume) cmd_resume "$service" ;;
    status) cmd_status "$service" ;;
    *)
      echo "error: unknown command '${command}'" >&2
      echo >&2
      usage >&2
      exit 1
      ;;
  esac
}

main "$@"