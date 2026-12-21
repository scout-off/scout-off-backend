-- Migration 006: chat threads and moderation tables (#1833)
-- Persistent records for scout-player messaging and content moderation.

CREATE TABLE IF NOT EXISTS chat_threads (
  id           TEXT    PRIMARY KEY,
  scout_wallet TEXT    NOT NULL,
  player_id    TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  UNIQUE (scout_wallet, player_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id            TEXT    PRIMARY KEY,
  thread_id     TEXT    NOT NULL REFERENCES chat_threads (id),
  sender_wallet TEXT    NOT NULL,
  body          TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'sent',
  created_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_created
  ON chat_messages (thread_id, created_at);

CREATE TABLE IF NOT EXISTS chat_blocks (
  id             TEXT    PRIMARY KEY,
  blocker_wallet TEXT    NOT NULL,
  blocked_wallet TEXT    NOT NULL,
  created_at     INTEGER NOT NULL,
  UNIQUE (blocker_wallet, blocked_wallet)
);

CREATE INDEX IF NOT EXISTS idx_chat_blocks_blocker
  ON chat_blocks (blocker_wallet);

CREATE TABLE IF NOT EXISTS chat_reports (
  id              TEXT    PRIMARY KEY,
  reporter_wallet TEXT    NOT NULL,
  reported_wallet TEXT    NOT NULL,
  thread_id       TEXT    NOT NULL,
  reason          TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'pending',
  created_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_reports_status
  ON chat_reports (status);
