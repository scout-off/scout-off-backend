-- Migration 041: chain-derived platform fee state and audit source columns (#2065, #1314).
-- Tracks the current platform fee per contract derived from on-chain
-- `platform_fee_updated` (`fee_upd`) events, and records the origin (`admin` vs
-- `chain`), ledger, and contract_id in `admin_fee_config_log`.

ALTER TABLE admin_fee_config_log ADD COLUMN source TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE admin_fee_config_log ADD COLUMN ledger INTEGER;
ALTER TABLE admin_fee_config_log ADD COLUMN contract_id TEXT;

CREATE TABLE IF NOT EXISTS platform_fee_config (
  contract_id TEXT    PRIMARY KEY,
  fee_bps     INTEGER NOT NULL,
  source      TEXT    NOT NULL DEFAULT 'chain',
  tx_hash     TEXT    NOT NULL,
  ledger      INTEGER,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_platform_fee_config_updated_at
  ON platform_fee_config (updated_at);
