-- Migration 042: on-chain reconciliation status for fee_withdrawals (PostgreSQL).
-- Mirrors db/042_fee_withdrawals_status.sql.

ALTER TABLE fee_withdrawals ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE fee_withdrawals ADD COLUMN IF NOT EXISTS external INTEGER NOT NULL DEFAULT 0;
