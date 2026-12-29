-- Migration 048: index for validator-scoped event lookups (#2059) (PostgreSQL)
-- migration-lint: no-transaction

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_validator_created_at
  ON events (validator, created_at DESC);
