-- Migration: webhook delivery attempt timeline (#2082)
-- One row per HTTP attempt made by postWebhookWithRetry().

CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id TEXT    NOT NULL,
  delivery_id     TEXT    NOT NULL,
  event_type      TEXT    NOT NULL,
  attempt         INTEGER NOT NULL,
  status          TEXT    NOT NULL,          -- 'success' | 'failure'
  status_code     INTEGER,
  error_message   TEXT,
  latency_ms      INTEGER,
  created_at      INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_delivery
  ON webhook_delivery_attempts (delivery_id, attempt);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_subscription
  ON webhook_delivery_attempts (subscription_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_attempts_created_at
  ON webhook_delivery_attempts (created_at);
