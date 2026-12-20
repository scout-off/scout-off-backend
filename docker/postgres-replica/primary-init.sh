#!/usr/bin/env bash
# Initializes streaming physical replication on the local postgres-primary
# container (docker-compose `--profile replica`, #2076).
set -euo pipefail

REPL_USER="${POSTGRES_REPLICATION_USER:-replicator}"
REPL_PASSWORD="${POSTGRES_REPLICATION_PASSWORD:-replicator_password}"
REPL_SLOT="${POSTGRES_REPLICATION_SLOT:-replica_slot_1}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${REPL_USER}') THEN
      CREATE ROLE ${REPL_USER} WITH REPLICATION LOGIN ENCRYPTED PASSWORD '${REPL_PASSWORD}';
    END IF;
  END
  \$\$;

  SELECT pg_create_physical_replication_slot('${REPL_SLOT}')
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_replication_slots WHERE slot_name = '${REPL_SLOT}'
  );
EOSQL

# Allow replication connections from sibling containers on the Compose network.
{
  echo "host replication ${REPL_USER} 0.0.0.0/0 scram-sha-256"
  echo "host replication ${REPL_USER} ::/0 scram-sha-256"
} >> "${PGDATA}/pg_hba.conf"
