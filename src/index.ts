import { initTracing, shutdownTracing } from './tracing';
initTracing();

import app, { setDraining } from './app';
import config from './config';
import { logger } from './utils/logger';
import { initDb, closeDb, fetchLastIndexedLedger, persistLastIndexedLedger } from './db';
import { startReadReplicas } from './db/read-replica';
import { stellarHealth, stellarBreaker } from './services/stellar';
import { checkHealth, retryPendingPins, reconcilePendingPins, ipfsBreaker } from './services/ipfs';
import { indexEvents } from './services/indexer';
import { initBlocklist } from './services/tokenBlocklist';
import { startDecayTimer } from './services/ipReputation';
import {
  initCacheInvalidationSubscriber,
  closeCacheInvalidationSubscriber,
} from './services/cache';
import {
  initSecurityEventSubscriber,
  closeSecurityEventSubscriber,
} from './services/securityEventPubSub';
import { closeRedisClients } from './services/redis';
import { runTierDivergenceCheck, getTierDivergenceTotal } from './services/tierDivergenceJob';
import { runScheduledAuditChainVerification } from './services/auditChainVerifier';
import {
  setTierDivergenceGetter,
  initEventLoopMonitoring,
  initGcMonitoring,
  incUnhandledRejections,
  registerCircuitBreaker,
} from './middleware/metrics';
import { drainAllSessions, setAcceptingSseSessions } from './routes/events';
import { startRetentionJob, stopRetentionJob } from './services/retention';
import {
  startFieldReencryptionJob,
  stopFieldReencryptionJob,
} from './services/fieldReencryptionJob';
import { applyHttpTimeouts } from './httpServer';
import { runShutdown } from './shutdown';

// Database initialization is now async - must be awaited
async function start() {
  // Register the tier-divergence counter getter so the metrics endpoint can
  // expose scout_off_tier_divergence_total without a circular import (#1132).
  setTierDivergenceGetter(getTierDivergenceTotal);

  // Register both circuit breakers so their states are exported as gauges
  // and their transitions are counted (#1573).
  registerCircuitBreaker(stellarBreaker);
  registerCircuitBreaker(ipfsBreaker);
  // Initialize runtime metrics monitoring (event-loop lag, GC).
  initEventLoopMonitoring();
  initGcMonitoring();

  try {
    await initDb();
  } catch (err) {
    logger.error('Failed to initialize database:', err);
    process.exit(1);
  }

  // Probe and start PostgreSQL read replicas when DATABASE_READ_URLS is set
  // (#2004). No-op for SQLite or when no replica URLs are configured.
  startReadReplicas();

  // Initialise the token revocation blocklist (prune expired rows, schedule
  // background pruning, and kick off a non-blocking Redis warm-up sync).
  initBlocklist();

  // Start the IP-reputation decay timer (not started as an import side effect).
  startDecayTimer();

  // Listen for cross-instance player-list cache invalidations on the Redis
  // pub/sub channel `invalidate:players` (no-op when REDIS_URL is unset).
  await initCacheInvalidationSubscriber();

  // Listen for cross-instance security events (wallet blocks, token revocations)
  // on Redis pub/sub channels (no-op when REDIS_URL is unset).
  await initSecurityEventSubscriber();

  // If INDEXER_BACKFILL_FROM_LEDGER is set and is less than the stored last_ledger,
  // reset last_ledger so the next poll replays from that point.
  if (config.backfillFromLedger !== null) {
    const stored = fetchLastIndexedLedger();
    if (config.backfillFromLedger < stored) {
      persistLastIndexedLedger(config.backfillFromLedger);
      logger.info(`Backfill: reset last_ledger from ${stored} to ${config.backfillFromLedger}`);
    }
  }

  startRetentionJob();
  startFieldReencryptionJob();

  // Run Soroban RPC startup checks (#1824): passphrase match, protocol version.
  // A passphrase mismatch in production throws here and aborts startup.
  // In non-production environments the error is logged but startup continues.
  try {
    const { runSorobanRpcStartupCheck } = await import('./services/sorobanRpcCheck');
    await runSorobanRpcStartupCheck();
  } catch (err) {
    logger.error('[soroban-check] Startup check failed — aborting:', err);
    process.exit(1);
  }

  await startServer();
}

async function startServer() {
  const server = app.listen(config.port, () => {
    logger.info(`ScoutOff backend running on port ${config.port} [${config.network}]`);
    applyHttpTimeouts(server, config.http);
    logger.info(
      `HTTP timeouts: keepAlive=${config.http.keepAliveTimeoutMs}ms ` +
        `headers=${config.http.headersTimeoutMs}ms request=${config.http.requestTimeoutMs}ms`,
    );
    // Log startup health of critical dependencies
    void (async () => {
      const statuses: Record<string, string> = {};

      try {
        await checkHealth();
        statuses.ipfs = 'ok';
        logger.info('Pinata credential validation successful');
      } catch (err) {
        statuses.ipfs = 'unavailable';
        logger.error('Pinata credential validation failed at startup:', err);
      }

      if (config.stellarHealthCheckEnabled) {
        try {
          const sOk = await stellarHealth();
          statuses.stellar = sOk ? 'ok' : 'unavailable';
        } catch {
          statuses.stellar = 'unavailable';
        }
      } else {
        statuses.stellar = 'disabled';
      }

      logger.info(`Startup health: ${JSON.stringify(statuses)}`);
    })();
  });

  // ── Job tracking ──────────────────────────────────────────────────────────
  // Wraps each background job so shutdown can observe whether one is running
  // and wait for it to complete before closing the DB.
  let inFlightJobs = 0;
  let isShuttingDown = false;

  function withJobTracking(fn: () => Promise<void>): () => Promise<void> {
    return async () => {
      inFlightJobs++;
      try {
        await fn();
      } finally {
        inFlightJobs--;
      }
    };
  }

  // Poll for new contract events. The interval is configurable because 5s
  // (roughly Stellar's ledger close time) is not right for every environment:
  // staging/testnet may want a slower poll to save RPC quota, sandboxes faster
  // (#1568). Validated in config (1000–300000 ms).
  const poll = withJobTracking(async () => {
    try {
      await indexEvents();
    } catch (err) {
      logger.error('Indexer error:', (err as Error).message);
    }
  });

  void poll();
  logger.info(`Indexer poll interval: ${config.indexerPollIntervalMs}ms`);
  const pollInterval = setInterval(poll, config.indexerPollIntervalMs);

  // Poll for IPFS retries
  const retryPins = withJobTracking(async () => {
    try {
      await retryPendingPins();
    } catch (err) {
      logger.error('IPFS retry worker error:', (err as Error).message);
    }
  });

  // Run once at startup for consistency with the reconcile and divergence
  // jobs, then schedule the interval. The interval is configurable via
  // IPFS_PIN_RETRY_INTERVAL_MS (default: 30000, min: 5000).
  void retryPins();
  const retryInterval = setInterval(retryPins, config.ipfsPinRetryIntervalMs);

  // Scheduled reconciliation of pending pins against Pinata & IPFS gateways
  const reconcilePins = withJobTracking(async () => {
    try {
      await reconcilePendingPins();
    } catch (err) {
      logger.error('IPFS reconcile worker error:', (err as Error).message);
    }
  });

  void reconcilePins();
  const reconcileInterval = setInterval(reconcilePins, config.ipfsReconcileIntervalMs);

  // Scheduled tier divergence check (#1132): compare derived (off-chain) tier
  // against stored progress_level; emits scout_off_tier_divergence_total metric
  // and structured log per mismatch. Interval configurable via TIER_DIVERGENCE_INTERVAL_MS.
  const runDivergenceCheck = withJobTracking(async () => {
    try {
      await runTierDivergenceCheck();
    } catch (err) {
      logger.error('Tier divergence check error:', (err as Error).message);
    }
  });

  void runDivergenceCheck();
  const divergenceInterval = setInterval(runDivergenceCheck, config.tierDivergence.intervalMs);

  // Scheduled audit-log hash-chain verification (#1539): verifies new audit
  // rows incrementally every AUDIT_VERIFY_INTERVAL_MS and walks the whole
  // chain every 
