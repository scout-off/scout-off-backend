-- Migration 003: subscriptions table
-- Tracks per-scout subscription state locally (renewal, cancellation).
-- Schema matches what src/services/indexer.ts queries; kept as its own file
-- (rather than folded into 003_subscriptions_and_trial_offers.sql) so it
-- always sorts and applies before that migration's redundant IF NOT EXISTS.
--
-- #2033: the indexer now projects `scout_subscribed` events into this table.
-- `expiry_ledger` is the raw ledger sequence emitted on-chain, while
-- `subscription_expiry` is the canonical Unix-seconds expiry derived from it
-- (ledgerCloseTime + (expiry_ledger - event.ledger) * averageLedgerSeconds).
-- `expires_at` is kept for backwards compatibility with existing readers and
-- is written with the same canonical Unix-seconds value.

CREATE TABLE IF NOT EXISTS subscriptions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  scout_wallet        TEXT    NOT NULL,
  tier                TEXT    NOT NULL,
  expires_at          INTEGER NOT NULL,
  expiry_ledger       INTEGER,
  subscription_expiry INTEGER,
  cancelled_at        INTEGER,
  created_at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_scout ON subscriptions (scout_wallet);
CREATE INDEX IF NOT EXISTS idx_subscriptions_scout_expiry ON subscriptions (scout_wallet, subscription_expiry);
```

```sql
-- Migration 003: subscriptions table (PostgreSQL)
-- Tracks per-scout subscription state locally (renewal, cancellation).
--
-- #2033: the indexer now projects `scout_subscribed` events into this table.
-- `expiry_ledger` is the raw ledger sequence emitted on-chain, while
-- `subscription_expiry` is the canonical Unix-seconds expiry derived from it
-- (ledgerCloseTime + (expiry_ledger - event.ledger) * averageLedgerSeconds).
-- `expires_at` is kept for backwards compatibility with existing readers and
-- is written with the same canonical Unix-seconds value.

CREATE TABLE IF NOT EXISTS subscriptions (
  id                  SERIAL PRIMARY KEY,
  scout_wallet        TEXT    NOT NULL,
  tier                TEXT    NOT NULL,
  expires_at          BIGINT  NOT NULL,
  expiry_ledger       BIGINT,
  subscription_expiry BIGINT,
  cancelled_at        BIGINT,
  created_at          BIGINT  NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_scout ON subscriptions (scout_wallet);
CREATE INDEX IF NOT EXISTS idx_subscriptions_scout_expiry ON subscriptions (scout_wallet, subscription_expiry);