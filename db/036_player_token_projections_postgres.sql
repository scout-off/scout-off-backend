-- 036_player_token_projections_postgres.sql
-- PostgreSQL twin of the SQLite migration that creates the player_token
-- projection tables. Keep schema parity with the SQLite migration.

CREATE TABLE IF NOT EXISTS player_token_supply (
    player_id TEXT PRIMARY KEY,
    total_supply BIGINT NOT NULL DEFAULT 0,
    issued_ledger BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS player_token_holdings (
    player_id TEXT NOT NULL,
    holder TEXT NOT NULL,
    balance BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (player_id, holder)
);

CREATE INDEX IF NOT EXISTS idx_player_token_holdings_player_id
    ON player_token_holdings (player_id);

CREATE INDEX IF NOT EXISTS idx_player_token_holdings_holder
    ON player_token_holdings (holder);

CREATE TABLE IF NOT EXISTS player_token_payouts (
    id BIGSERIAL PRIMARY KEY,
    player_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    recipient TEXT NOT NULL,
    amount BIGINT NOT NULL DEFAULT 0,
    ledger BIGINT NOT NULL DEFAULT 0,
    tx_hash TEXT NOT NULL,
    event_index INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tx_hash, event_index)
);

CREATE INDEX IF NOT EXISTS idx_player_token_payouts_player_id
    ON player_token_payouts (player_id);

CREATE INDEX IF NOT EXISTS idx_player_token_payouts_recipient
    ON player_token_payouts (recipient);