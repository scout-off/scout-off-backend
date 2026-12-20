-- Migration 041: chain-derived platform fee state and audit source columns (PostgreSQL, #2065, #1314).
-- Mirrors db/041_platform_fee_state.sql with BIGINT timestamps and ledger numbers.

ALTER TABLE admin_fee_config_log ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE admin_fee_config_log ADD COLUMN IF NOT EXISTS ledger BIGINT;
ALTER TABLE admin_fee_config_log ADD COLUMN IF NOT EXISTS contract_id TEXT;

CREATE TABLE IF NOT EXISTS platform_fee_config (
  contract_id TEXT    PRIMARY KEY,
  fee_bps     INTEGER NOT NULL,
  source      TEXT    NOT NULL DEFAULT 'chain',
  tx_hash     TEXT    NOT NULL,
  ledger      BIGINT,
  updated_at  BIGINT  NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_platform_fee_config_updated_at
  ON platform_fee_config (updated_at);
