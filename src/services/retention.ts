import { createHash, randomUUID } from 'crypto';
import { mkdir, open, unlink, realpath } from 'fs/promises';
import path from 'path';
import { gzipSync } from 'zlib';
import config from '../config';
import { asUnixMillis } from '../utils/time';
import { AuditLogRow, getDriver, purgeExpiredIdempotencyKeys } from '../db';
import { DbTxHandle } from '../db/driver';
import {
  isAuthoritativeEventType,
  nonAuthoritativeEventTypes as NON_AUTHORITATIVE_EVENT_TYPES,
  RetentionPolicy,
  retentionTargets,
} from '../retentionPolicy';
import {
  auditChainContent,
  canonicalJSON,
  computeChainHash,
  GENESIS_HASH,
} from '../utils/hashChain';
import {
  AuditCheckpoint,
  checkpointArchivePath,
  latestAuditCheckpoint,
  signCheckpoint,
} from '../utils/auditCheckpoint';
import { logger } from '../utils/logger';
import { recordRetentionRun } from './retentionMetrics';

const DAY_MS = 86400000;
type Row = Record<string, unknown>;
export interface RetentionResult {
  table: string;
  eligible: number;
  deleted: number;
  batches: number;
  /** Events that will be archived (not deleted) because they are authoritative. */
  archived?: number;
  /** Events that will be deleted because they are non-authoritative. */
  deletable?: number;
  /** True when the policy archives instead of deleting. */
  archiveOnly?: boolean;
}
export interface EventRetentionImpact {
  authoritativeEligible: number;
  nonAuthoritativeEligible: number;
  byType: Record<string, number>;
  allowEventDelete: boolean;
  archiveOnly: boolean;
}

function eventTypeFilter(): string {
  // Only explicitly non-authoritative types may ever be deleted. Everything
  // else (including unknown/future types) is treated as authoritative.
  const placeholders = NON_AUTHORITATIVE_EVENT_TYPES.map(() => '?').join(',');
  return ` AND type IN (${placeholders})`;
}

function predicate(policy: RetentionPolicy): string {
  const extra =
    policy.table === 'events'
      ? eventTypeFilter()
      : policy.table === 'webhook_dead_letters'
        ? " AND locked_by IS NULL AND status <> 'in_progress'"
        : policy.table === 'data_export_jobs'
          ? " AND status IN ('completed', 'failed')"
          : '';
  // Both SQLite datetime() defaults and ISO timestamps occur in the dead-letter
  // table. Normalize the separator before comparison (audit uses ISO too).
  const column =
    retentionTargets[policy.table].clock === 'iso'
      ? `REPLACE(${policy.column}, 'T', ' ')`
      : policy.column;
  return `${column} < ?${extra}`;
}
function predicateParams(policy: RetentionPolicy): unknown[] {
  return policy.table === 'events' ? [...NON_AUTHORITATIVE_EVENT_TYPES] : [];
}
function cutoff(policy: RetentionPolicy, now: number): number | string {
  const ms = now - policy.days * DAY_MS;
  const clock = retentionTargets[policy.table].clock;
  if (clock === 'iso') return new Date(ms).toISOString().replace('T', ' ');
  if (clock === 's') return Math.floor(now / 1000) - policy.days * 86400;
  return ms;
}

/** Authoritative events are archived rather than deleted unless explicitly allowed. */
function shouldArchiveEvents(policy: RetentionPolicy): boolean {
  if (policy.table !== 'events') return false;
  if (policy.strategy === 'archive-with-checkpoint') return true;
  return !config.retention.allowEventDelete;
}

async function selectBatch(
  tx: DbTxHandle,
  policy: RetentionPolicy,
  before: string | number,
): Promise<Row[]> {
  const key = retentionTargets[policy.table].key;
  if (policy.table === 'audit_log') {
    // Only archive a contiguous PREFIX. An old row after a recent/backdated
    // entry must wait; skipping the recent entry would destroy the chain.
    const rows = await tx.all<AuditLogRow>('SELECT * FROM audit_log ORDER BY id LIMIT ?', [
      config.retention.batchSize,
    ]);
    const prefix: AuditLogRow[] = [];
    for (const row of rows) {
      if (
        Date.parse(row.created_at) >= Date.parse(String(before)) ||
        !Number.isFinite(Date.parse(row.created_at))
      )
        break;
      prefix.push(row);
    }
    return prefix as unknown as Row[];
  }
  const lock = config.dbDriver === 'postgres' ? ' FOR UPDATE' : '';
  return tx.all<Row>(
    // sql-injection-ok: table/key/predicate come from the retentionTargets allowlist; values are bound.
    `SELECT * FROM ${policy.table} WHERE ${predicate(policy)} ORDER BY ${key} LIMIT ?${lock}`,
    [before, ...predicateParams(policy), config.retention.batchSize],
  );
}

/**
 * Select the next batch of authoritative events to archive. These are events
 * older than the cutoff whose type is NOT in the non-authoritative allowlist.
 */
async function selectAuthoritativeEventBatch(
  tx: DbTxHandle,
  policy: RetentionPolicy,
  before: string | number,
): Promise<Row[]> {
  const key = retentionTargets[policy.table].key;
  const placeholders = NON_AUTHORITATIVE_EVENT_TYPES.map(() => '?').join(',');
  const lock = config.dbDriver === 'postgres' ? ' FOR UPDATE' : '';
  return tx.all<Row>(
    // sql-injection-ok: table/key from the retentionTargets allowlist; type list is bound.
    `SELECT * FROM events WHERE REPLACE(created_at, 'T', ' ') < ? AND type NOT IN (${placeholders}) ORDER BY ${key} LIMIT ?${lock}`,
    [before, ...NON_AUTHORITATIVE_EVENT_TYPES, config.retention.batchSize],
  );
}

async function archiveEvents(rows: Row[]): Promise<AuditCheckpoint> {
  if (!config.retention.checkpointKey)
    throw new Error('Event retention archiving requires a signing key');
  await mkdir(config.retention.archiveDir, { recursive: true, mode: 0o700 });
  const filename = `events-${randomUUID()}.ndjson.gz`;
  const ndjson = rows.map((row) => canonicalJSON(row)).join('\n') + '\n';
  const compressed = gzipSync(Buffer.from(ndjson, 'utf8'));
  const handle = await open(checkpointArchivePath(filename), 'wx', 0o600);
  try {
    await handle.writeFile(compressed);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (process.platform !== 'win32') {
    const directory = await open(config.retention.archiveDir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  const last = rows[rows.length - 1];
  const content = {
    last_id: Number(last.id),
    last_hash: createHash('sha256').update(ndjson).digest('hex'),
    previous_hash: GENESIS_HASH,
    archive_file: filename,
    archive_sha256: createHash('sha256').update(compressed).digest('hex'),
    created_at: new Date().toISOString(),
  };
  return { ...content, signature: signCheckpoint(content) };
}

async function archiveAudit(rows: Row[], previousHash: string): Promise<AuditCheckpoint> {
  let hash = previousHash;
  for (const row of rows as unknown as AuditLogRow[]) {
    const calculated = computeChainHash(
      auditChainContent({
        action: row.action,
        adminWallet: row.admin_wallet,
        queryParams: row.query_params,
        createdAt: row.created_at,
        eventSource: row.event_source,
      }),
      hash,
    );
    if (row.prev_hash !== hash || row.hash !== calculated)
      throw new Error(`Refusing to archive invalid audit row ${row.id}`);
    hash = row.hash;
  }
  await mkdir(config.retention.archiveDir, { recursive: true, mode: 0o700 });
  const filename = `audit-${randomUUID()}.json`;
  const contents = canonicalJSON({ previous_hash: previousHash, rows });
  const handle = await open(checkpointArchivePath(filename), 'wx', 0o600);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Persist directory metadata where supported. A failure leaves an orphan
  // archive but never permits deleting the source rows.
  if (process.platform !== 'win32') {
    const directory = await open(config.retention.archiveDir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  const content = {
    last_id: Number(rows[rows.length - 1].id),
    last_hash: hash,
    previous_hash: previousHash,
    archive_file: filename,
    archive_sha256: createHash('sha256').update(contents).digest('hex'),
    created_at: new Date().toISOString(),
  };
  return { ...content, signature: signCheckpoint(content) };
}

async function removeExportArchive(row: Row): Promise<void> {
  if (!row.archive_path) return;
  // Resolve symlinks and enforce the dedicated export root before deleting.
  // A path outside this root is a configuration error, never a delete target.
  let target: string;
  try {
    target = await realpath(String(row.archive_path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const root = await realpath(config.retention.exportDir);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Export archive lies outside DATA_EXPORT_ARCHIVE_DIR');
  await unlink(target);
}

/** One bounded, atomic batch. Archive I/O precedes the mutation transaction. */
async function pruneBatch(policy: RetentionPolicy, before: string | number): Promise<number> {
  const driver = getDriver();
  let archive: AuditCheckpoint | undefined;
  let archivedRows: Row[] | undefined;
  const archiveEventsMode = shouldArchiveEvents(policy);
  if (policy.table === 'audit_log') {
    if (!config.retention.checkpointKey) throw new Error('Audit retention requires a signing key');
    const snapshot = await driver.transaction(async (tx) => {
      await tx.lockForWrite('audit_log');
      return {
        rows: await selectBatch(tx, policy, before),
        checkpoint: await latestAuditCheckpoint(tx),
      };
    });
    if (!snapshot.rows.length) return 0;
    archivedRows = snapshot.rows;
    archive = await archiveAudit(snapshot.rows, snapshot.checkpoint?.last_hash ?? GENESIS_HASH);
  } else if (archiveEventsMode) {
    const snapshot = await driver.transaction(async (tx) => {
      await tx.lockForWrite('events');
      return selectAuthoritativeEventBatch(tx, policy, before);
    });
    if (!snapshot.length) return 0;
    archivedRows = snapshot;
    archive = await archiveEvents(snapshot);
  }
  return driver.transaction(async (tx) => {
    await tx.lockForWrite('retention');
    if (policy.table === 'audit_log') await tx.lockForWrite('audit_log');
    if (policy.table === 'events' && archiveEventsMode) await tx.lockForWrite('events');
    if (policy.table === 'idempotency_keys')
      return purgeExpiredIdempotencyKeys(
        asUnixMillis(Number(before)),
        config.retention.batchSize,
        tx,
      );
    const rows =
      policy.table === 'events' && archiveEventsMode
        ? await selectAuthoritativeEventBatch(tx, policy, before)
        : await selectBatch(tx, policy, before);
    if (!rows.length) return 0;
    if (archive) {
      if (policy.table === 'events') {
        if (canonicalJSON(rows) !== canonicalJSON(archivedRows)) {
          // Another process made progress while this process wrote its archive.
          // Leave the harmless orphan; do not prune a different prefix.
          return 0;
        }
        await tx.run(
          `INSERT INTO audit_checkpoints
          (last_id, last_hash, previous_hash, archive_file, archive_sha256, created_at, signature) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            archive.last_id,
            archive.last_hash,
            archive.previous_hash,
            archive.archive_file,
            archive.archive_sha256,
            archive.created_at,
            archive.signature,
          ],
        );
      } else {
        const previous = await latestAuditCheckpoint(tx);
        if (
          canonicalJSON(rows) !== canonicalJSON(archivedRows) ||
          (previous?.last_hash ?? GENESIS_HASH) !== archive.previous_hash
        ) {
          // Another process made progress while this process wrote its archive.
          // Leave the harmless orphan; do not prune a different prefix.
          return 0;
        }
        await tx.run(
          `INSERT INTO audit_checkpoints
          (last_id, last_hash, previous_hash, archive_file, archive_sha256, created_at, signature) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            archive.last_id,
            archive.last_hash,
            archive.previous_hash,
            archive.archive_file,
            archive.archive_sha256,
            archive.created_at,
            archive.signature,
          ],
        );
      }
    }
    if (policy.table === 'profile_views') {
      const secondsPerDay = retentionTargets[policy.table].clock === 's' ? 86400 : DAY_MS;
      for (const row of rows) {
        await tx.run(
          `INSERT INTO profile_view_daily (player_id, scout_wallet, day, view_count) VALUES (?, ?, ?, 1)
          ON CONFLICT (player_id, scout_wallet, day) DO UPDATE SET view_count = profile_view_daily.view_count + 1`,
          [row.player_id, row.scout_wallet, Math.floor(Number(row.viewed_at) / secondsPerDay)],
        );
      }
    }
    if (policy.table === 'data_export_jobs') {
      for (const row of rows) {
        await removeExportArchive(row);
        await tx.run('DELETE FROM export_download_tokens WHERE job_id = ?', [row.id]);
      }
    }
    const key = retentionTargets[policy.table].key;
    const ids = rows.map((row) => row[key]);
    if (policy.table === 'events' && archiveEventsMode) {
      // Authoritative events are archived, never deleted. Role memberships are
      // derived from events, so they must survive retention untouched.
      return 0;
    }
    if (policy.table === 'audit_log') {
      // SQLite deployments may not have foreign_keys enabled; never rely on
      // cascading deletion to enforce the PII retention boundary.
      await tx.run(
        // sql-injection-ok: generated `?` placeholders; ids are bound values.
        `DELETE FROM audit_log_pii WHERE audit_log_id IN (${ids.map(() => '?').join(',')})`,
        ids,
      );
    }
    const result = await tx.run(
      // sql-injection-ok: table/key from the retentionTargets allowlist; ids are bound values.
      `DELETE FROM ${policy.table} WHERE ${key} IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    return result.changes;
  });
}

/**
 * Compute the impact of event retention without mutating anything. Used by
 * `GET /api/admin/retention/dry-run` to show what would be archived vs deleted.
 */
export async function getEventRetentionImpact(now = Date.now()): Promise<EventRetentionImpact> {
  const policy = config.retention.policies.find((p) => p.table === 'events');
  const allowEventDelete = config.retention.allowEventDelete;
  if (!policy) {
    return {
      authoritativeEligible: 0,
      nonAuthoritativeEligible: 0,
      byType: {},
      allowEventDelete,
      archiveOnly: true,
    };
  }
  const before = cutoff(policy, now);
  const placeholders = NON_AUTHORITATIVE_EVENT_TYPES.map(() => '?').join(',');
  const rows = await getDriver().all<{ type: string; count: string | number }>(
    // sql-injection-ok: type list is bound; table is fixed.
    `SELECT type, COUNT(*) AS count FROM events WHERE REPLACE(created_at, 'T', ' ') < ? GROUP BY type`,
    [before],
  );
  const byType: Record<string, number> = {};
  let authoritativeEligible = 0;
  let nonAuthoritativeEligible = 0;
  for (const row of rows) {
    const count = Number(row.count ?? 0);
    byType[row.type] = count;
    if (isAuthoritativeEventType(row.type)) authoritativeEligible += count;
    else nonAuthoritativeEligible += count;
  }
  void placeholders;
  return {
    authoritativeEligible,
    nonAuthoritativeEligible,
    byType,
    allowEventDelete,
    archiveOnly: !allowEventDelete,
  };
}

let running = false;
let stopping = false;
/** Dry runs issue SELECTs only, including no filesystem writes or metric changes. */
export async function runRetention(dryRun = false, now = Date.now()): Promise<RetentionResult[]> {
  if (running) throw new Error('Retention is already running');
  running = true;
  try {
    const results: RetentionResult[] = [];
    for (const policy of config.retention.policies) {
      const before = cutoff(policy, now);
      const count = await getDriver().get<{ count: string | number }>(
        // sql-injection-ok: table/predicate come from the retentionTargets allowlist; values are bound.
        `SELECT COUNT(*) AS count FROM ${policy.table} WHERE ${predicate(policy)}`,
        [before, ...predicateParams(policy)],
      );
      const result: RetentionResult = {
        table: policy.table,
        eligible: Number(count?.count ?? 0),
        deleted: 0,
        batches: 0,
      };
      if (policy.table === 'events') {
        const archiveOnly = shouldArchiveEvents(policy);
        result.archiveOnly = archiveOnly;
        if (archiveOnly) {
          const authCount = await getDriver().get<{ count: string | number }>(
            // sql-injection-ok: type list is bound; table is fixed.
            `SELECT COUNT(*) AS count FROM events WHERE REPLACE(created_at, 'T', ' ') < ? AND type NOT IN (${NON_AUTHORITATIVE_EVENT_TYPES.map(() => '?').join(',')})`,
            [before, ...NON_AUTHORITATIVE_EVENT_TYPES],
          );
          result.archived = Number(authCount?.count ?? 0);
          result.deletable = result.eligible;
        } else {
          result.deletable = result.eligible;
        }
      }
      results.push(result);
      if (dryRun) continue;
      for (let batch = 0; batch < config.retention.maxBatches && !stopping; batch++) {
        const deleted = await pruneBatch(policy, before);
        if (!deleted) break;
        result.deleted += deleted;
        result.batches++;
        recordRetentionRun(policy.table, deleted, false);
        await new Promise((resolve) => setTimeout(resolve, config.retention.pauseMs));
      }
      recordRetentionRun(policy.table, 0, !stopping);
      logger.info({ ...result }, 'Retention sweep completed');
    }
    return results;
  } finally {
    running = false;
  }
}

let timer: NodeJS.Timeout | undefined;
let inFlight: Promise<unknown> | undefined;
export function startRetentionJob(): void {
  if (!config.retention.enabled || timer || inFlight) return;
  stopping = false;
  const schedule = () => {
    if (stopping) return;
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = runRetention()
        .catch((err) => logger.error({ err }, 'Retention sweep failed'))
        .finally(() => {
          inFlight = undefined;
          schedule();
        });
    }, config.retention.intervalMs);
    timer.unref();
  };
  schedule();
}
export async function stopRetentionJob(): Promise<void> {
  stopping = true;
  if (timer) clearTimeout(timer);
  timer = undefined;
  await inFlight;
}
