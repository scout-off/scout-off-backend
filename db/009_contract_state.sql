-- Migration 009: contract_state
-- Tracks the paused state of each contract, derived from on-chain `pause` events
-- and seeded on startup by simulating each contract.

CREATE TABLE IF NOT EXISTS contract_state (
    contract_id TEXT PRIMARY KEY,
    paused BOOLEAN NOT NULL DEFAULT FALSE,
    changed_ledger BIGINT,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_contract_state_paused ON contract_state (paused);
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>