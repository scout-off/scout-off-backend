/** Explicit opt-in, request-scoped reads on monitored PostgreSQL replicas.
 * Never routes transactions, writes, indexer jobs or reads after a signed write marker.
 */
import config from '../config';
import { PostgresDriver } from './postgres-driver';
import type { DbDriver, DbTxHandle } from './driver';
import { canReadReplica } from '../middleware/readYourWrites';

interface ReplicaState {
  driver: PostgresDriver;
  label: string;
  healthy: boolean;
  lagSeconds: number;
  checkedAt: number;
}
const states: ReplicaState[] = [];
let nextReplica = 0;
let probeTimer: NodeJS.Timeout | null = null;
let probeInFlight = false;

/** Strip credentials (and query string) from a replica URL for use as a metric label. */
export function redactReplicaLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.host || 'unknown';
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return `${host}${path}`;
  } catch {
    return 'invalid-url';
  }
}

function isFresh(state: ReplicaState, now: number): boolean {
  return state.healthy && now - state.checkedAt < config.databaseReplicaStalenessMs;
}

/** Snapshot of per-replica health for the Prometheus exporter (see middleware/metrics.ts). */
export function getReplicaMetrics(): Array<{
  label: string;
  healthy: boolean;
  lagSeconds: number;
}> {
  return states.map((s) => ({ label: s.label, healthy: s.healthy, lagSeconds: s.lagSeconds }));
}

/** Rejects with `message` if `promise` does not settle within `timeoutMs`. */
function probeWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function getReplicaHealth(): {
  configured: boolean;
  healthy: boolean;
  lagSeconds: number | null;
} {
  if (states.length === 0) return { configured: false, healthy: false, lagSeconds: null };
  const now = Date.now();
  const healthy = states.filter((x) => isFresh(x, now));
  return {
    configured: true,
    healthy: healthy.length > 0,
    lagSeconds: healthy.length ? Math.min(...healthy.map((x) => x.lagSeconds)) : null,
  };
}
export function chooseReadDriver(primary: DbDriver): DbDriver {
  if (!canReadReplica()) return primary;
  const now = Date.now();
  const usable = states.filter((s) => isFresh(s, now));
  if (!usable.length) return primary;
  const state = usable[nextReplica++ % usable.length];
  // Only read methods ever touch a replica. A mistaken mutation against this
  // handle still goes to the primary, and transaction callbacks remain atomic.
  return {
    all: <T>(sql: string, params?: unknown[]) => state.driver.all<T>(sql, params),
    get: <T>(sql: string, params?: unknown[]) => state.driver.get<T>(sql, params),
    value: <T>(sql: string, params?: unknown[]) => state.driver.value<T>(sql, params),
    run: (sql: string, params?: unknown[]) => primary.run(sql, params),
    exec: (sql: string) => primary.exec(sql),
    lockForWrite: (key: string) => primary.lockForWrite(key),
    transaction: <T>(fn: (tx: DbTxHandle) => Promise<T>) => primary.transaction(fn),
    close: () => Promise.resolve(), // Lifecycle is owned by stopReadReplicas().
  };
}
export async function probeReplicas(): Promise<void> {
  if (probeInFlight) return;
  probeInFlight = true;
  try {
    const threshold = config.databaseReplicaMaxLagSeconds;
    const timeoutMs = config.databaseReplicaProbeTimeoutMs;
    await Promise.all(
      states.map(async (s) => {
        try {
          const result = await probeWithTimeout(
            s.driver.get<{
              is_standby: boolean;
              lag_seconds: number | string | null;
            }>(
              'SELECT pg_is_in_recovery() AS is_standby, EXTRACT(EPOCH FROM (clock_timestamp() - pg_last_xact_replay_timestamp())) AS lag_seconds',
            ),
            timeoutMs,
            `replica probe timed out after ${timeoutMs}ms`,
          );
          const lag = Number(result?.lag_seconds);
          s.lagSeconds = lag;
          s.healthy =
            result?.is_standby === true &&
            result.lag_seconds !== null &&
            Number.isFinite(lag) &&
            lag >= 0 &&
            lag <= threshold;
        } catch {
          s.healthy = false;
          s.lagSeconds = Number.POSITIVE_INFINITY;
        }
        s.checkedAt = Date.now();
      }),
    );
  } finally {
    probeInFlight = false;
  }
}

function scheduleProbe(): void {
  if (states.length === 0) return;
  probeTimer = setTimeout(() => {
    void probeReplicas().finally(() => {
      if (states.length > 0) scheduleProbe();
    });
  }, config.databaseReplicaProbeIntervalMs);
  probeTimer.unref();
}

export async function startReadReplicas(): Promise<void> {
  if (config.dbDriver !== 'postgres' || states.length > 0 || config.databaseReadUrls.length === 0)
    return;
  for (const url of config.databaseReadUrls) {
    const driver = new PostgresDriver(url, config.databaseSsl, config.databasePoolSize, {
      statementTimeoutMs: config.databaseStatementTimeoutMs,
      queryTimeoutMs: config.databaseQueryTimeoutMs,
      idleInTransactionSessionTimeoutMs: config.databaseIdleTransactionTimeoutMs,
    });
    states.push({
      driver,
      label: redactReplicaLabel(url),
      healthy: false,
      lagSeconds: Number.POSITIVE_INFINITY,
      checkedAt: 0,
    });
  }
  await probeReplicas(); // Offline replicas never block primary database startup.
  scheduleProbe();
}
export async function stopReadReplicas(): Promise<void> {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = null;
  await Promise.all(states.splice(0).map((s) => s.driver.close()));
}
