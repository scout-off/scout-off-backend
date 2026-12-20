import { createHash, randomBytes } from 'crypto';
import { PoolClient } from 'pg';
import { pool } from '../config/database';
import { logger } from '../utils/logger';
import { auditService } from './audit';
import { tokenBlocklist } from '../utils/tokenBlocklist';
import { walletTokenSessions } from './walletTokenSessions';
import { eventBroadcaster } from '../utils/eventBroadcaster';
import { fieldCipher } from '../utils/fieldCipher';
import { getScoutDataInventory, ScoutDataTable } from './scoutDataInventory';

export interface ErasureTableCount {
  table: string;
  action: 'delete' | 'pseudonymize' | 'retain';
  rowsAffected: number;
}

export interface ErasureResult {
  wallet: string;
  jobId: string;
  status: 'completed' | 'in_progress' | 'failed';
  startedAt: string;
  completedAt?: string;
  actor: string;
  actorType: 'owner' | 'admin';
  tableCounts: ErasureTableCount[];
  totalChanges: number;
  tokensRevoked: number;
  sseSessionsClosed: number;
  keyMaterialRotated: boolean;
  idempotent: boolean;
}

export interface ErasureJob {
  jobId: string;
  wallet: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  actor: string;
  actorType: 'owner' | 'admin';
  startedAt: string;
  completedAt?: string;
  tableCounts: ErasureTableCount[];
  totalChanges: number;
  error?: string;
  cursor?: string;
}

const ERASURE_SALT_PREFIX = 'scout-erasure-salt:';

function getErasureSalt(): string {
  const salt = process.env.SCOUT_ERASURE_SALT;
  if (!salt) {
    throw new Error('SCOUT_ERASURE_SALT environment variable is required for scout erasure');
  }
  return salt;
}

function hashWallet(wallet: string): string {
  return createHash('sha256')
    .update(`${ERASURE_SALT_PREFIX}${getErasureSalt()}:${wallet.toLowerCase()}`)
    .digest('hex');
}

function generateJobId(): string {
  return `erase_${Date.now()}_${randomBytes(8).toString('hex')}`;
}

/**
 * Tables whose rows are deleted outright during erasure.
 */
const DELETE_TABLES: string[] = [
  'scout_bookmarks',
  'bookmark_folders',
  'scout_player_notes',
  'scout_saved_searches',
  'saved_search_notifications',
  'api_keys',
  'webhook_deliveries',
  'webhook_dead_letters',
  'webhook_subscriptions',
  'wallet_token_sessions',
  'subscriptions',
  'idempotency_keys',
];

/**
 * Tables whose rows are pseudonymized (wallet replaced with salted hash).
 */
const PSEUDONYMIZE_TABLES: string[] = ['profile_views', 'contact_unlocks'];

/**
 * Tables retained but with PII redacted.
 */
const RETAIN_TABLES: string[] = ['audit_log'];

interface TableColumnMap {
  [table: string]: {
    walletColumn: string;
    additionalWhere?: string;
  };
}

const TABLE_COLUMNS: TableColumnMap = {
  scout_bookmarks: { walletColumn: 'scout_wallet' },
  bookmark_folders: { walletColumn: 'scout_wallet' },
  scout_player_notes: { walletColumn: 'scout_wallet' },
  scout_saved_searches: { walletColumn: 'scout_wallet' },
  saved_search_notifications: { walletColumn: 'scout_wallet' },
  api_keys: { walletColumn: 'wallet' },
  webhook_deliveries: { walletColumn: 'wallet' },
  webhook_dead_letters: { walletColumn: 'wallet' },
  webhook_subscriptions: { walletColumn: 'wallet' },
  wallet_token_sessions: { walletColumn: 'wallet' },
  subscriptions: { walletColumn: 'wallet' },
  idempotency_keys: { walletColumn: 'wallet' },
  profile_views: { walletColumn: 'viewer_wallet' },
  contact_unlocks: { walletColumn: 'wallet' },
  audit_log: { walletColumn: 'actor_wallet' },
};

async function tableExists(client: PoolClient, table: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [table]
  );
  return (result.rowCount ?? 0) > 0;
}

async function columnExists(client: PoolClient, table: string, column: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column]
  );
  return (result.rowCount ?? 0) > 0;
}

async function deleteFromTable(
  client: PoolClient,
  table: string,
  wallet: string
): Promise<number> {
  if (!(await tableExists(client, table))) {
    return 0;
  }
  const col = TABLE_COLUMNS[table]?.walletColumn;
  if (!col || !(await columnExists(client, table, col))) {
    return 0;
  }
  const result = await client.query(
    `DELETE FROM ${table} WHERE LOWER(${col}) = LOWER($1)`,
    [wallet]
  );
  return result.rowCount ?? 0;
}

async function pseudonymizeTable(
  client: PoolClient,
  table: string,
  wallet: string,
  hashedWallet: string
): Promise<number> {
  if (!(await tableExists(client, table))) {
    return 0;
  }
  const col = TABLE_COLUMNS[table]?.walletColumn;
  if (!col || !(await columnExists(client, table, col))) {
    return 0;
  }
  const result = await client.query(
    `UPDATE ${table} SET ${col} = $1 WHERE LOWER(${col}) = LOWER($2)`,
    [hashedWallet, wallet]
  );
  return result.rowCount ?? 0;
}

async function redactAuditLog(
  client: PoolClient,
  wallet: string,
  hashedWallet: string
): Promise<number> {
  if (!(await tableExists(client, 'audit_log'))) {
    return 0;
  }
  const hasActorWallet = await columnExists(client, 'audit_log', 'actor_wallet');
  if (!hasActorWallet) {
    return 0;
  }
  // Consistent with migration 030_audit_log_pii: replace wallet with salted hash
  // and redact any PII fields in metadata.
  const result = await client.query(
    `UPDATE audit_log
     SET actor_wallet = $1,
         metadata = CASE
           WHEN metadata IS NULL THEN NULL
           ELSE metadata - 'wallet' - 'email' - 'ip' - 'user_agent' - 'wallet_address'
         END
     WHERE LOWER(actor_wallet) = LOWER($2)`,
    [hashedWallet, wallet]
  );
  return result.rowCount ?? 0;
}

async function rotateScoutKeyMaterial(wallet: string): Promise<boolean> {
  try {
    if (typeof (fieldCipher as any).rotateScoutKey === 'function') {
      await (fieldCipher as any).rotateScoutKey(wallet);
      return true;
    }
    if (typeof (fieldCipher as any).cryptoShred === 'function') {
      await (fieldCipher as any).cryptoShred(wallet);
      return true;
    }
    if (typeof (fieldCipher as any).deleteScoutKey === 'function') {
      await (fieldCipher as any).deleteScoutKey(wallet);
      return true;
    }
    logger.warn('fieldCipher does not expose a key rotation/crypto-shred method; skipping key rotation', {
      wallet: hashWallet(wallet).slice(0, 12),
    });
    return false;
  } catch (err) {
    logger.error('Failed to rotate scout key material', { error: (err as Error).message });
    throw err;
  }
}

async function revokeTokens(wallet: string): Promise<number> {
  let revoked = 0;
  try {
    if (typeof (tokenBlocklist as any).revokeAllForWallet === 'function') {
      revoked += await (tokenBlocklist as any).revokeAllForWallet(wallet);
    } else if (typeof (tokenBlocklist as any).add === 'function') {
      // Fallback: blocklist the wallet itself as a subject
      await (tokenBlocklist as any).add(wallet);
      revoked += 1;
    }
  } catch (err) {
    logger.error('Failed to revoke tokens via tokenBlocklist', { error: (err as Error).message });
    throw err;
  }
  try {
    if (typeof (walletTokenSessions as any).revokeAllSessions === 'function') {
      revoked += await (walletTokenSessions as any).revokeAllSessions(wallet);
    }
  } catch (err) {
    logger.error('Failed to revoke wallet token sessions', { error: (err as Error).message });
    throw err;
  }
  return revoked;
}

async function closeSseSessions(wallet: string): Promise<number> {
  try {
    if (typeof (eventBroadcaster as any).closeSessionsForWallet === 'function') {
      return await (eventBroadcaster as any).closeSessionsForWallet(wallet);
    }
    if (typeof (eventBroadcaster as any).closeAllForWallet === 'function') {
      return await (eventBroadcaster as any).closeAllForWallet(wallet);
    }
    if (typeof (eventBroadcaster as any).closeSessions === 'function') {
      return await (eventBroadcaster as any).closeSessions(wallet);
    }
    logger.warn('eventBroadcaster does not expose a session-closing method');
    return 0;
  } catch (err) {
    logger.error('Failed to close SSE sessions', { error: (err as Error).message });
    throw err;
  }
}

/**
 * Execute the transactional portion of erasure.
 */
async function runTransactionalErasure(
  wallet: string,
  hashedWallet: string
): Promise<ErasureTableCount[]> {
  const client = await pool.connect();
  const counts: ErasureTableCount[] = [];
  try {
    await client.query('BEGIN');

    for (const table of DELETE_TABLES) {
      const rows = await deleteFromTable(client, table, wallet);
      counts.push({ table, action: 'delete', rowsAffected: rows });
    }

    for (const table of PSEUDONYMIZE_TABLES) {
      const rows = await pseudonymizeTable(client, table, wallet, hashedWallet);
      counts.push({ table, action: 'pseudonymize', rowsAffected: rows });
    }

    for (const table of RETAIN_TABLES) {
      const rows = await redactAuditLog(client, wallet, hashedWallet);
      counts.push({ table, action: 'retain', rowsAffected: rows });
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return counts;
}

export interface EraseScoutOptions {
  wallet: string;
  actor: string;
  actorType: 'owner' | 'admin';
  jobId?: string;
}

/**
 * Perform a full, idempotent erasure of a scout wallet.
 */
export async function eraseScout(options: EraseScoutOptions): Promise<ErasureResult> {
  const { wallet, actor, actorType } = options;
  const jobId = options.jobId ?? generateJobId();
  const startedAt = new Date().toISOString();
  const hashedWallet = hashWallet(wallet);

  logger.info('Starting scout erasure', {
    jobId,
    walletHash: hashedWallet.slice(0, 12),
    actorType,
  });

  // Validate inventory is available (shared with export #1497)
  const inventory = getScoutDataInventory();
  if (!inventory || inventory.length === 0) {
    logger.warn('Scout data inventory is empty; proceeding with built-in table list');
  }

  let tableCounts: ErasureTableCount[] = [];
  let tokensRevoked = 0;
  let sseSessionsClosed = 0;
  let keyMaterialRotated = false;

  try {
    // 1. Transactional DB erasure
    tableCounts = await runTransactionalErasure(wallet, hashedWallet);

    // 2. Crypto-shred encrypted notes key material
    keyMaterialRotated = await rotateScoutKeyMaterial(wallet);

    // 3. Revoke tokens
    tokensRevoked = await revokeTokens(wallet);

    // 4. Close SSE sessions
    sseSessionsClosed = await closeSseSessions(wallet);
  } catch (err) {
    logger.error('Scout erasure failed', {
      jobId,
      walletHash: hashedWallet.slice(0, 12),
      error: (err as Error).message,
    });
    await auditService.log({
      action: 'scout.erasure.failed',
      actor,
      actorType,
      target: hashedWallet,
      metadata: {
        jobId,
        error: (err as Error).message,
      },
    });
    throw err;
  }

  const totalChanges = tableCounts.reduce((sum, c) => sum + c.rowsAffected, 0);
  const completedAt = new Date().toISOString();
  const idempotent = totalChanges === 0 && tokensRevoked === 0 && sseSessionsClosed === 0;

  const result: ErasureResult = {
    wallet: hashedWallet,
    jobId,
    status: 'completed',
    startedAt,
    completedAt,
    actor,
    actorType,
    tableCounts,
    totalChanges,
    tokensRevoked,
    sseSessionsClosed,
    keyMaterialRotated,
    idempotent,
  };

  // Audit the run (no erased data — only counts and hashed wallet)
  await auditService.log({
    action: 'scout.erasure.completed',
    actor,
    actorType,
    target: hashedWallet,
    metadata: {
      jobId,
      startedAt,
      completedAt,
      totalChanges,
      tokensRevoked,
      sseSessionsClosed,
      keyMaterialRotated,
      idempotent,
      tableCounts: tableCounts.map((c) => ({
        table: c.table,
        action: c.action,
        rowsAffected: c.rowsAffected,
      })),
    },
  });

  logger.info('Scout erasure completed', {
    jobId,
    walletHash: hashedWallet.slice(0, 12),
    totalChanges,
    idempotent,
  });

  return result;
}

/**
 * Resumable job support for long-running erasure.
 * Persists job state in an in-memory map; production deployments should back this
 * with a durable store (e.g. erasure_jobs table).
 */
const activeJobs = new Map<string, ErasureJob>();

export function getErasureJob(jobId: string): ErasureJob | undefined {
  return activeJobs.get(jobId);
}

export function listErasureJobs(): ErasureJob[] {
  return Array.from(activeJobs.values());
}

export async function startErasureJob(options: EraseScoutOptions): Promise<ErasureJob> {
  const jobId = options.jobId ?? generateJobId();
  const job: ErasureJob = {
    jobId,
    wallet: hashWallet(options.wallet),
    status: 'pending',
    actor: options.actor,
    actorType: options.actorType,
    startedAt: new Date().toISOString(),
    tableCounts: [],
    totalChanges: 0,
  };
  activeJobs.set(jobId, job);

  // Run asynchronously; caller can poll via getErasureJob
  setImmediate(async () => {
    job.status = 'in_progress';
    try {
      const result = await eraseScout({ ...options, jobId });
      job.status = 'completed';
      job.completedAt = result.completedAt;
      job.tableCounts = result.tableCounts;
      job.totalChanges = result.totalChanges;
    } catch (err) {
      job.status = 'failed';
      job.error = (err as Error).message;
      job.completedAt = new Date().toISOString();
    }
  });

  return job;
}

export async function resumeErasureJob(jobId: string): Promise<ErasureJob | undefined> {
  const job = activeJobs.get(jobId);
  if (!job) return undefined;
  if (job.status === 'completed') return job;
  // Re-run erasure; idempotent so safe to resume
  job.status = 'in_progress';
  try {
    const result = await eraseScout({
      wallet: job.wallet,
      actor: job.actor,
      actorType: job.actorType,
      jobId,
    });
    job.status = 'completed';
    job.completedAt = result.completedAt;
    job.tableCounts = result.tableCounts;
    job.totalChanges = result.totalChanges;
  } catch (err) {
    job.status = 'failed';
    job.error = (err as Error).message;
    job.completedAt = new Date().toISOString();
  }
  return job;
}

export const scoutErasureService = {
  eraseScout,
  startErasureJob,
  getErasureJob,
  listErasureJobs,
  resumeErasureJob,
  hashWallet,
  DELETE_TABLES,
  PSEUDONYMIZE_TABLES,
  RETAIN_TABLES,
};

export default scoutErasureService;