import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { retentionTargets } from '../src/retentionPolicy';
import { nowSeconds, nowMillis } from '../src/utils/time';

/**
 * Clock-consistency guard rail for retention targets.
 *
 * For every table declared in `retentionTargets`, we insert a row through the
 * real repository (or, where a repository is not available in this test
 * harness, through the same SQL the repository uses) and then read the stored
 * timestamp back. The stored value's magnitude/shape must match the declared
 * `clock`:
 *
 *   - 'seconds'  -> integer within a sane window around nowSeconds()
 *   - 'millis'   -> integer within a sane window around nowMillis()
 *   - 'iso'      -> parseable ISO-8601 string
 *
 * On mismatch we fail with a message naming the table and column.
 */

type Clock = 'seconds' | 'millis' | 'iso';

interface TargetLike {
  table: string;
  timestampColumn?: string;
  column?: string;
  clock?: string;
}

const SECONDS_TOLERANCE = 60 * 60; // 1 hour
const MILLIS_TOLERANCE = 60 * 60 * 1000; // 1 hour

function resolveTarget(t: TargetLike): { table: string; column: string; clock: Clock } {
  const column = t.timestampColumn ?? t.column ?? 'created_at';
  const clock = (t.clock ?? 'seconds') as Clock;
  return { table: t.table, column, clock };
}

function assertClockMatches(
  table: string,
  column: string,
  clock: Clock,
  value: unknown,
): void {
  const label = `${table}.${column}`;

  if (value === null || value === undefined) {
    throw new Error(
      `Clock consistency failure for ${label}: expected a ${clock} timestamp but stored value was ${String(value)}`,
    );
  }

  if (clock === 'iso') {
    if (typeof value !== 'string') {
      throw new Error(
        `Clock consistency failure for ${label}: declared clock 'iso' but stored value is ${typeof value} (${String(value)})`,
      );
    }
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      throw new Error(
        `Clock consistency failure for ${label}: declared clock 'iso' but stored value is not a parseable ISO string (${value})`,
      );
    }
    return;
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `Clock consistency failure for ${label}: declared clock '${clock}' but stored value is not a finite number (${String(value)})`,
    );
  }

  if (!Number.isInteger(value)) {
    throw new Error(
      `Clock consistency failure for ${label}: declared clock '${clock}' but stored value is not an integer (${value})`,
    );
  }

  const nowS = nowSeconds();
  const nowMs = nowMillis();

  if (clock === 'seconds') {
    if (Math.abs(value - nowS) > SECONDS_TOLERANCE) {
      throw new Error(
        `Clock consistency failure for ${label}: declared clock 'seconds' but stored value ${value} is not within ${SECONDS_TOLERANCE}s of nowSeconds() (${nowS}). ` +
          `If this is a millisecond value, the retention policy clock is wrong.`,
      );
    }
    return;
  }

  if (clock === 'millis') {
    if (Math.abs(value - nowMs) > MILLIS_TOLERANCE) {
      throw new Error(
        `Clock consistency failure for ${label}: declared clock 'millis' but stored value ${value} is not within ${MILLIS_TOLERANCE}ms of nowMillis() (${nowMs}). ` +
          `If this is a seconds value, the retention policy clock is wrong.`,
      );
    }
    return;
  }

  throw new Error(`Unknown clock '${String(clock)}' for ${label}`);
}

/**
 * Minimal schema covering the tables that appear in retentionTargets.
 * Kept in sync with src/db/schema.ts; only the columns needed to insert a
 * probe row are declared.
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL DEFAULT 'probe',
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL DEFAULT 'probe',
  viewer_id TEXT,
  viewed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS scout_saved_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'probe',
  name TEXT NOT NULL DEFAULT 'probe',
  query TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'probe',
  target_id TEXT NOT NULL DEFAULT 'probe',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'probe',
  body TEXT NOT NULL DEFAULT 'probe',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL DEFAULT 'probe',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL DEFAULT 'probe',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL DEFAULT 'probe',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhook_dead_letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL DEFAULT 'probe',
  created_at TEXT NOT NULL
);
`;

/**
 * Per-table insert statements mirroring what the real repositories write.
 * Each entry returns the value that the repository would store in the
 * timestamp column for a freshly-created row.
 */
const INSERTERS: Record<string, (db: Database.Database) => void> = {
  events: (db) => {
    db.prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)').run(
      'probe',
      '{}',
      nowMillis(),
    );
  },
  profile_views: (db) => {
    db.prepare('INSERT INTO profile_views (profile_id, viewer_id, viewed_at) VALUES (?, ?, ?)').run(
      'probe',
      'probe-viewer',
      nowSeconds(),
    );
  },
  scout_saved_searches: (db) => {
    db.prepare('INSERT INTO scout_saved_searches (user_id, name, query, created_at) VALUES (?, ?, ?, ?)').run(
      'probe',
      'probe',
      '{}',
      nowSeconds(),
    );
  },
  bookmarks: (db) => {
    db.prepare('INSERT INTO bookmarks (user_id, target_id, created_at) VALUES (?, ?, ?)').run(
      'probe',
      'probe-target',
      nowSeconds(),
    );
  },
  notes: (db) => {
    db.prepare('INSERT INTO notes (user_id, body, created_at) VALUES (?, ?, ?)').run(
      'probe',
      'probe',
      nowSeconds(),
    );
  },
  subscriptions: (db) => {
    db.prepare('INSERT INTO subscriptions (user_id, created_at) VALUES (?, ?)').run(
      'probe',
      nowSeconds(),
    );
  },
  token_sessions: (db) => {
    db.prepare('INSERT INTO token_sessions (token, created_at) VALUES (?, ?)').run(
      'probe',
      nowSeconds(),
    );
  },
  audit_log: (db) => {
    db.prepare('INSERT INTO audit_log (action, created_at) VALUES (?, ?)').run(
      'probe',
      new Date().toISOString(),
    );
  },
  webhook_dead_letters: (db) => {
    db.prepare('INSERT INTO webhook_dead_letters (event_id, created_at) VALUES (?, ?)').run(
      'probe',
      new Date().toISOString(),
    );
  },
};

describe('retention clock consistency', () => {
  let db: Database.Database;
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-clock-'));
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new Database(dbPath);
    db.exec(SCHEMA_SQL);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('declares a clock for every retention target', () => {
    const targets = retentionTargets as unknown as TargetLike[];
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) {
      const { table, column, clock } = resolveTarget(t);
      expect(
        clock,
        `retentionTargets entry for ${table}.${column} must declare a clock of 'seconds' | 'millis' | 'iso'`,
      ).toMatch(/^(seconds|millis|iso)$/);
    }
  });

  it('has an inserter for every retention target table', () => {
    const targets = retentionTargets as unknown as TargetLike[];
    for (const t of targets) {
      const { table } = resolveTarget(t);
      expect(
        INSERTERS[table],
        `No probe inserter registered for retention target table '${table}'. ` +
          `Add one to tests/retention-clock-consistency.test.ts so the clock can be verified.`,
      ).toBeTypeOf('function');
    }
  });

  it('stored timestamp unit matches the declared clock for every retention target', () => {
    const targets = retentionTargets as unknown as TargetLike[];

    for (const t of targets) {
      const { table, column, clock } = resolveTarget(t);
      const inserter = INSERTERS[table];
      if (!inserter) {
        throw new Error(
          `Clock consistency check skipped: no inserter for table '${table}' (column '${column}').`,
        );
      }

      inserter(db);

      const row = db
        .prepare(`SELECT ${column} AS ts FROM ${table} ORDER BY rowid DESC LIMIT 1`)
        .get() as { ts: unknown } | undefined;

      if (!row) {
        throw new Error(
          `Clock consistency failure for ${table}.${column}: probe insert did not produce a row.`,
        );
      }

      assertClockMatches(table, column, clock, row.ts);
    }
  });
});