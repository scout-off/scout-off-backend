-- 009_contract_state_postgres.sql
-- Tracks the paused state of each contract, derived from on-chain `pause` events
-- and seeded on startup via contract simulation. Used to short-circuit writes
-- while a contract is paused and to inform clients via health/admin/SSE.

CREATE TABLE IF NOT EXISTS contract_state (
    contract_id TEXT PRIMARY KEY,
    paused BOOLEAN NOT NULL DEFAULT FALSE,
    changed_ledger BIGINT,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_contract_state_paused ON contract_state (paused);
CREATE INDEX IF NOT EXISTS idx_contract_state_changed_at ON contract_state (changed_at);
</｜｜DSML｜｜ parameter>