-- Migration 046: ledger-based subscription expiry (#2033) (PostgreSQL)
-- `expiry_ledger` is the ledger sequence emitted on-chain; `subscription_expiry`
-- is the Unix-seconds expiry derived from it. Both are NULL for rows created by
-- the HTTP purchase path until the matching on-chain event is indexed.

ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS expiry_ledger BIGINT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS subscription_expiry BIGINT;
