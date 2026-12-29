-- Migration: webhook delivery attempt timeline (PostgreSQL) (#2082)
-- Dedicated counterpart because the SQLite default uses strftime().

CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  id              SERIAL  PRIMARY KEY,
  subscription_id TEXT    NOT NULL,
  delivery_id     TEXT    NOT NULL,
  event_type      TEXT    NOT NULL,
  attempt         INTEGER NOT NULL,
  status          TEXT    NOT NULL,
  status_code     INTEGER,
  error_message   TEXT,
  latency_ms      INTEGER,
  created_at      BIGINT  NOT NULL DEFAULT (extract(epoch from now()) * 1000)::bigint
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_delivery
  ON webhook_delivery_attempts (delivery_id, attempt);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_subscription
  ON webhook_delivery_attempts (subscription_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_created_at
  ON webhook_delivery_attempts (created_at);
