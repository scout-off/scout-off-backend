-- Migration 045: contract paused state (#2032) (PostgreSQL)
-- Last known paused state per contract. Written by the indexer when it applies
-- on-chain `pause` events, and optimistically by the admin pause endpoints.

CREATE TABLE IF NOT EXISTS contract_state (
  contract_id    TEXT    PRIMARY KEY,
  paused         INTEGER NOT NULL DEFAULT 0, -- 0 | 1
  changed_ledger BIGINT,                     -- NULL until confirmed by an on-chain event
  changed_at     BIGINT  NOT NULL            -- Unix milliseconds
);
