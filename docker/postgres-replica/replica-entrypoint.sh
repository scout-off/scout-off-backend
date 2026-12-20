#!/bin/sh
# Bootstraps a PostgreSQL physical streaming read replica from postgres-primary
# using `pg_basebackup` with `-R` (writes `standby.signal` + `primary_conninfo`)
# and starts PostgreSQL in hot-standby mode (docker-compose `--profile replica`, #2076).
set -eu

PRIMARY_HOST="${POSTGRES_PRIMARY_HOST:-postgres-primary}"
PRIMARY_PORT="${POSTGRES_PRIMARY_PORT:-5432}"
REPL_USER="${POSTGRES_REPLICATION_USER:-replicator}"
REPL_PASSWORD="${POSTGRES_REPLICATION_PASSWORD:-replicator_password}"
REPL_SLOT="${POSTGRES_REPLICATION_SLOT:-replica_slot_1}"
PGDATA="${PGDATA:-/var/lib/postgresql/data}"

if [ ! -s "${PGDATA}/PG_VERSION" ]; then
  echo "[postgres-replica] Waiting for primary ${PRIMARY_HOST}:${PRIMARY_PORT}..."
  until pg_isready -h "${PRIMARY_HOST}" -p "${PRIMARY_PORT}" -U "${REPL_USER}" >/dev/null 2>&1; do
    sleep 1
  done

  echo "[postgres-replica] Seeding data directory via pg_basebackup (slot=${REPL_SLOT})..."
  rm -rf "${PGDATA:?}"/*
  PGPASSWORD="${REPL_PASSWORD}" pg_basebackup \
    -h "${PRIMARY_HOST}" \
    -p "${PRIMARY_PORT}" \
    -U "${REPL_USER}" \
    -D "${PGDATA}" \
    -Fp \
    -Xs \
    -P \
    -R \
    -S "${REPL_SLOT}"

  # Ensure primary_conninfo is explicit and hot_standby is enabled.
  if ! grep -q "hot_standby" "${PGDATA}/postgresql.auto.conf" 2>/dev/null; then
    echo "hot_standby = 'on'" >> "${PGDATA}/postgresql.auto.conf"
  fi

  chown -R postgres:postgres "${PGDATA}"
  chmod 0700 "${PGDATA}"
fi

exec su-exec postgres postgres -D "${PGDATA}" -c hot_standby=on
