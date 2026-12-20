-- 036_player_token_projections.sql
-- Projection tables for player_token contract events:
--   token_issued, token_bought, token_fee_distributed
-- These tables are maintained idempotently inside the indexer apply transaction
-- and can be rebuilt from the event log (see rebuildPlayerTokenProjections).

CREATE TABLE IF NOT EXISTS player_token_supply (
  player_id     TEXT    NOT NULL,
  total_supply  TEXT    NOT NULL DEFAULT '0',
  issued_ledger INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (player_id)
);

CREATE INDEX IF NOT EXISTS idx_player_token_supply_issued_ledger
  ON player_token_supply (issued_ledger);

CREATE TABLE IF NOT EXISTS player_token_holdings (
  player_id  TEXT    NOT NULL,
  holder     TEXT    NOT NULL,
  balance    TEXT    NOT NULL DEFAULT '0',
  updated_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (player_id, holder)
);

CREATE INDEX IF NOT EXISTS idx_player_token_holdings_holder
  ON player_token_holdings (holder);

CREATE INDEX IF NOT EXISTS idx_player_token_holdings_player_balance
  ON player_token_holdings (player_id, balance);

CREATE TABLE IF NOT EXISTS player_token_payouts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id     TEXT    NOT NULL,
  recipient     TEXT    NOT NULL,
  amount        TEXT    NOT NULL,
  fee_bps       INTEGER,
  ledger        INTEGER NOT NULL,
  tx_hash       TEXT    NOT NULL,
  event_index   INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tx_hash, event_index, player_id, recipient)
);

CREATE INDEX IF NOT EXISTS idx_player_token_payouts_player
  ON player_token_payouts (player_id, ledger);

CREATE INDEX IF NOT EXISTS idx_player_token_payouts_recipient
  ON player_token_payouts (recipient, ledger);

CREATE INDEX IF NOT EXISTS idx_player_token_payouts_ledger
  ON player_token_payouts (ledger);