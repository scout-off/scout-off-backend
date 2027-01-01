-- Migration 046: ledger-based subscription expiry (#2033)
-- `expiry_ledger` is the ledger sequence emitted on-chain; `subscription_expiry`
-- is the Unix-seconds expiry derived from it. Both are NULL for rows created by
-- the HTTP purchase path until the matching on-chain event is indexed.

ALTER TABLE subscriptions ADD COLUMN expiry_ledger INTEGER;
ALTER TABLE subscriptions ADD COLUMN subscription_expiry INTEGER;
