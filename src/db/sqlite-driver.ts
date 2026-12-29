/**
 * SQLite driver implementation.
 * Uses better-sqlite3 for fast, synchronous database access, wrapped in an
 * async interface so callers are portable across SqliteDriver/PostgresDriver.
 */

import type Database from 'better-sqlite3';
import { DbConstraintError, DbDriver, DbTxHandle } from './driver';

/**
 * Translate a better-sqlite3 constraint violation into a driver-neutral
 * DbConstraintError. Any other error is returned unchanged so callers can
 * still surface genuine driver failures.
 */
function translateSqliteError(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string') return err;

  let kind: DbConstraintError['kind'] | undefined;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    kind = 'unique';
  } else if (code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    kind = 'foreign_key';
  } else if (code === 'SQLITE_CONSTRAINT_NOTNULL') {
    kind = 'not_null';
  }
  if (!kind) return err;

  // better-sqlite3 messages look like:
  //   UNIQUE constraint failed: scout_saved_searches.scout_wallet, scout_saved_searches.name
  //   FOREIGN KEY constraint failed
  //   NOT NULL constraint failed: bookmark_folders.name
  const message = err.message ?? '';
  let table: string | undefined;
  let constraint: string | undefined;
  const match = /constraint failed:\s*(.+)$/i.exec(message);
  if (match) {
    const columns = match[1]
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const tables = new Set<string>();
    for (const col of columns) {
      const dot = col.indexOf('.');
      if (dot > 0) tables.add(col.slice(0, dot));
    }
    if (tables.size === 1) table = [...tables][0];
    constraint = columns.join(', ');
  }

  return new DbConstraintError(kind, { constraint, table, cause: err });
}

export class SqliteDriver implements DbDriver {
  /**
   * better-sqlite3 exposes a single, synchronous connection. Transactions
   * are implemented as manual BEGIN/COMMIT/ROLLBACK (see `transaction()`
   * below) rather than db.transaction(fn), because fn here is async — and
   * db.transaction()'s built-in wrapper assumes its callback returns
   * synchronously, which an async function never does (it returns a pending
   * Promise immediately, so the wrapper would COMMIT before the callback's
   * queries actually ran). Manual BEGIN/COMMIT sidesteps that, but it means
   * two overlapping transaction() calls on this one connection would
   * otherwise interleave their BEGIN/COMMIT pairs. This queue guarantees at
   * most one transaction is in flight at a time, which is also what a
   * single-writer SQLite connection needs for correctness regardless.
   */
  private txQueue: Promise<unknown> = Promise.resolve();

  constructor(private db: Database.Database) {}

  async all<T>(sql: string, params?: unknown[]): Promise<T[]> {
    try {
      const stmt = this.db.prepare(sql);
      return (params ? stmt.all(...params) : stmt.all()) as T[];
    } catch (err) {
      throw translateSqliteError(err);
    }
  }

  async get<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
    try {
      const stmt = this.db.prepare(sql);
      return (params ? stmt.get(...params) : stmt.get()) as T | undefined;
    } catch (err) {
      throw translateSqliteError(err);
    }
  }

  async value<T>(sql: string, params?: unknown[]): Promise<T | undefined> {
    try {
      const stmt = this.db.prepare(sql);
      const row = params ? stmt.get(...params) : stmt.get();
      if (!row) return undefined;
      // Return the first column value
      return Object.values(row as Record<string, unknown>)[0] as T;
    } catch (err) {
      throw translateSqliteError(err);
    }
  }

  async run(sql: string, params?: unknown[]): Promise<{ changes: number; lastId: number }> {
    try {
      const stmt = this.db.prepare(sql);
      const info = params ? stmt.run(...params) : stmt.run();
      return {
        changes: info.changes,
        lastId: typeof info.lastInsertRowid === 'number' ? info.lastInsertRowid : 0,
      };
    } catch (err) {
      throw translateSqliteError(err);
    }
  }

  async exec(sql: string): Promise<void> {
    try {
      this.db.exec(sql);
    } catch (err) {
      throw translateSqliteError(err);
    }
  }

  /**
   * No-op — see DbTxHandle.lockForWrite. The txQueue below already ensures
   * at most one transaction runs at a time on this connection, so there is
   * never a second concurrent transaction to race against.
   */
  async lockForWrite(_key: string): Promise<void> {}

  transaction<T>(fn: (tx: DbTxHandle) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const tx: DbTxHandle = {
        all: this.all.bind(this),
        get: this.get.bind(this),
        value: this.value.bind(this),
        run: this.run.bind(this),
        exec: this.exec.bind(this),
        lockForWrite: this.lockForWrite.bind(this),
      };
      try {
        this.db.exec('BEGIN IMMEDIATE');
      } catch (err) {
        throw translateSqliteError(err);
      }
      try {
        const result = await fn(tx);
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackErr) {
          console.error('[db] Rollback failed:', rollbackErr);
        }
        throw err;
      }
    };

    // Chain onto the queue so this transaction only starts once every
    // previously-queued one has fully committed/rolled back, and make sure a
    // failed transaction doesn't wedge the queue for subsequent callers.
    const scheduled = this.txQueue.then(run, run);
    this.txQueue = scheduled.catch(() => undefined);
    return scheduled;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
