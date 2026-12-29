import express, { RequestHandler, Response } from 'express';
import cors, { CorsOptions } from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import vary from 'vary';
import config, { API_PREFIX, API_V1_PREFIX, API_V2_PREFIX } from './config';
import authRoutes from './routes/auth';
import playerRoutes from './routes/player';
import scoutRoutes from './routes/scout';
import validatorRoutes from './routes/validator';
import adminRoutes from './routes/admin';
import chatRoutes from './routes/chat';
import moderationRoutes from './routes/moderation';
import { errorHandler } from './middleware/errorHandler';
import { requestLogger } from './middleware/requestLogger';
import { securityHeaders } from './middleware/securityHeaders';
import { correlationId } from './middleware/correlationId';
import { traceId } from './middleware/traceId';
import { responseTime } from './middleware/responseTime';
import { stellarHealth, stellarBreaker } from './services/stellar';
import { checkHealth } from './services/ipfs';
import { mountGraphQL } from './graphql';
import { ErrorCode } from './utils/errorCodes';
import {
  metricsMiddleware,
  createMetricsHandler,
  getStuckPendingPinsCount,
} from './middleware/metrics';
import { metricsGuard } from './middleware/metricsGuard';
import { ipReputationMiddleware } from './middleware/ipReputation';
import { noStoreAuthenticated } from './middleware/noStoreAuthenticated';
import { createTimeout, requestTimeout } from './middleware/timeout';
import {
  indexerLedgerLag,
  indexerLastSuccessAt,
  indexerPollFailuresTotal,
} from './services/indexer';
import { getDriver } from './db';
import { withTimeout } from './utils/withTimeout';
import { getVersionInfo } from './version';
import { apiVersion } from './middleware/apiVersion';
import { versionRouting } from './middleware/versionRouting';
import docsRouter from './routes/docs';
import eventsRoutes from './routes/events';
import { logger } from './utils/logger';
import { trackInFlightRequest, drainAwareConnectionMiddleware } from './shutdown';
import { requireRole } from './middleware/auth';
import { getHealthDependencies } from './controllers/healthDependenciesController';
import {
  playerRoutes as playerRoutesV2,
  scoutRoutes as scoutRoutesV2,
  validatorRoutes as validatorRoutesV2,
  adminRoutes as adminRoutesV2,
  eventsRoutes as eventsRoutesV2,
  versioningDemoRoutes as versioningDemoRoutesV2,
} from './routes/v2';

/** Probe the database with a lightweight SELECT 1. Works identically under
 *  DB_DRIVER=sqlite and DB_DRIVER=postgres — both go through DbDriver, so
 *  neither driver can hang the event loop while this is in flight.
 *  Resolves 'ok' or 'error'; never rejects.
 *  A configurable timeout (default 2 s) guards against a locked/unreachable DB
 *  hanging the health check.
 */
async function probeDb(timeoutMs = 2_000): Promise<'ok' | 'error'> {
  return withTimeout(() => getDriver().get('SELECT 1'), timeoutMs);
}

/** Probe DB writability with a heartbeat-row upsert into indexer_state.
 *  Catches disk-full/permissions regressions (SQLite) or connection-pool
 *  exhaustion (PostgreSQL) that a read-only SELECT 1 would miss.
 *  Resolves 'ok' or 'error'; never rejects.
 *  A configurable timeout (default 2 s) guards against a locked/unreachable DB
 *  hanging the readiness check.
 */
async function probeDbWritable(timeoutMs = 2_000): Promise<'ok' | 'error'> {
  return withTimeout(
    () =>
      getDriver().run(
        "INSERT INTO indexer_state (key, value) VALUES ('health_heartbeat', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [String(Date.now())],
      ),
    timeoutMs,
  );
}

// ─── CORS ─────────────────────────────────────────────────────────────────────
//
// Allowed origins are driven by the CORS_ALLOWED_ORIGINS env var (comma-separated).
// In development and test we default to '*' (any origin).
// In production/staging we use an explicit allowlist; if none is configured we
// log a warning and reject all cross-origin requests.

const isDevOrTest = config.nodeEnv === 'development' || config.nodeEnv === 'test';
const allowedOrigins = config.corsAllowedOrigins;
const wildcardPatterns = config.corsWildcardPatterns;

if (!isDevOrTest && (!allowedOrigins || allowedOrigins.length === 0)) {
  logger.warn(
    '[cors] WARNING: CORS_ALLOWED_ORIGINS is not set in production. ' +
      'All cross-origin requests will be rejected.',
  );
}

const isWildcard = allowedOrigins.includes('*');

const corsOptions: CorsOptions = {
  // Callback-based origin so we can do per-request allow/deny
  origin: (origin, callback) => {
    // Same-origin or server-to-server (no Origin header) — always allow
    if (!origin) {
      callback(null, true);
      return;
    }

    // Wildcard: allow all (dev / test only)
    if (isWildcard) {
      callback(null, '*');
      return;
    }

    // Exact allowlist check (case-sensitive)
    if (allowedOrigins.includes(origin)) {
      // Set Vary: Origin to ensure caches don't mix responses for different origins
      callback(null, origin);
      return;
    }

    // Wildcard subdomain pattern check: lowercase origin host for comparison.
    // Scheme and port must match exactly (patterns are anchored regexes).
    for (const pattern of wildcardPatterns) {
      if (pattern.test(origin)) {
        // Set Vary: Origin so CDN/proxy caches don't serve one origin's
        // response to a request from a different origin.
        callback(null, origin);
        return;
      }
    }

    // Not in the allowlist — suppress the CORS header (no error thrown so the
    // request still gets a response body, but the browser will block it)
    callback(null, false);
  },
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-API-Key',
    'X-Correlation-ID',
    'X-Idempotency-Key',
    'X-API-Version',
    'API-Version',
  ],
  exposedHeaders: [
    'ETag',
    'X-Correlation-ID',
    'X-Trace-Id',
    'X-Response-Time',
    'X-API-Version',
    'API-Version',
    'Location',
    'Retry-After',
    'X-RateLimit-Reputation-Limit',
    'Idempotent-Replayed',
    'X-Read-After',
  ],
  // credentials cannot be used with a wildcard origin (CORS spec); only enable
  // it when we are using an explicit allowlist or wildcard pattern match
  credentials: !isWildcard,
  maxAge: 86400, // 24 hours — browsers cache pre-flight for this duration
  preflightContinue: false,
  optionsSuccessStatus: 204,
};

const app = express();
// Track process startup time for readiness grace period
const processStartTime = Date.now();

/**
 * Draining flag — set to true when SIGTERM/SIGINT is received.
 * Readiness probes return 503 immediately once this is set so that load
 * balancers stop routing new traffic before the server closes.
 * Liveness probes continue returning 200 so Kubernetes doesn't restart
 * the pod while it is draining.
 */
let _draining = false;
export function setDraining(): void {
  _draining = true;
}
export function isDraining(): boolean {
  return _draining;
}

// Track in-flight requests so graceful shutdown can wait for them instead of
// waiting for every socket to close (#1538). Mounted before routing so streams
// and keep-alive requests are counted too.
app.use(trackInFlightRequest);
// Ask keep-alive clients not to reuse their socket once draining has started.
app.use(drainAwareConnectionMiddleware(isDraining));
// Disable Express's default X-Powered-By header. helmet() also does this, but
// being explicit here ensures it is suppressed regardless of middleware order.
app.disable('x-powered-by');
// Disable Express's automatic ETag on every response — it would also tag
// error bodies (e.g. 404s). ETags are set explicitly where conditional GET
// support is actually implemented (see getPlayer).
app.set('etag', false);

// Apply CORS with the callback-based options built above.
// Also handle pre-flight OPTIONS requests explicitly so they short-circuit
// before any auth or body-parser middleware runs. Express 5 (path-to-regexp
// v8) rejects a bare '*' route — '/*splat' is the v8 catch-all form.
app.options('/*splat', cors(corsOptions));
app.use(cors(corsOptions));
// Set Vary: Origin on any response that reflects a specific origin back to the
// client, so shared caches (CDN, proxy) don't serve one origin's response
// to requests from a different origin.
app.use((_req, res, next) => {
  if (!isWildcard) {
    // vary() appends the token only if it is not already present, matching
    // tokens exactly (so e.g. "X-Origin-Foo" does not suppress "Origin").
    vary(res, 'Origin');
  }
  next();
});
app.use(
  compression({
    threshold: config.compressionThresholdBytes,
    filter: (req, res) => {
      // Skip compression for SSE endpoints
      if (/^\/api\/(v[12]\/)?events\/stream/.test(req.path)) {
        return false;
      }
      return compression.filter(req, res);
    },
  }),
);
// Log compressed response sizes. The compression middleware already appends
// Accept-Encoding to Vary, so we must not overwrite Vary here — doing so would
// drop Vary: Origin and break CORS cache safety (#2042).
app.use((req, res, next) => {
  const originalEnd = res.end.bind(res);
  res.end = ((...args: Parameters<Response['end']>) => {
    // Streaming responses (e.g. CSV export) call res.write() before
    // res.end(), which flushes headers immediately — by the time this
    // wrapped end() runs, headers may already be sent. Only touch headers
    // while it's still safe to.
    if (!res.headersSent && res.getHeader('content-encoding')) {
      if (config.logLevel === 'debug') {
        logger.debug(
          `[compression] ${req.method} ${req.path} - encoding: ${res.getHeader('content-encoding')}`,
        );
      }
    }
    return originalEnd(...args);
  }) as Response['end'];
  next();
});
app.use(requestTimeout);
app.use(correlationId);
app.use(traceId);
// Overlapping headers (CSP, nosniff, frame options, referrer-policy, HSTS) are
// owned exclusively by securityHeaders below — disable those helmet modules so
// each header has exactly one source of truth.
app.use(
  helmet({
    contentSecurityPolicy: false,
    xContentTypeOptions: false,
    xFrameOptions: false,
    referrerPolicy: false,
    strictTransportSecurity: false,
  }),
);
app.use(securityHeaders);
app.use(responseTime);
// versionRouting records the API-Version request-header override, so it must
// run before apiVersion, which reads it to set API-Version (canonical) and
// X-API-Version (deprecated alias) on every response.
app.use(versionRouting);
app.use(apiVersion);
// Configure Express body parser with per-route JSON payload size limits.
// Upload endpoints (player registration, milestone evidence) accept larger payloads.
// Auth endpoints are restricted to prevent DoS via large JWT bodies.
// All other routes use the global JSON_PAYLOAD_LIMIT (default 1 MB).
const uploadJsonParser = express.json({ limit: config.bodyLimit.upload });
const authJsonParser = express.json({ limit: config.bodyLimit.auth });
const defaultJsonParser = express.json({ limit: config.bodyLimit.json });

const UPLOAD_PATHS = new Set([
  '/api/players/register',
  '/api/v1/players/register',
  '/api/v2/players/register',
  '/api/validators/milestone',
  '/api/v1/validators/milestone',
  '/api/v2/validators/milestone',
]);
const AUTH_PATHS = new Set(['/auth/token', '/auth/challenge', '/auth/refresh', '/auth/logout']);

app.use((req, res, next) => {
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    if (UPLOAD_PATHS.has(req.path)) return uploadJsonParser(req, res, next);
    if (AUTH_PATHS.has(req.path)) return authJsonParser(req, res, next);
  }
  defaultJsonParser(req, res, next);
});
app.use(requestLogger);
// Collect per-route request counts, latency, and error counts for /metrics.
app.use(metricsMiddleware);
// IP reputation layer — runs after metrics so the finish hook in
// metricsMiddleware is registered first, keeping score increments in order.
app.use(ipReputationMiddleware);

// Operational endpoints must never be cached by a CDN or proxy, otherwise load
// balancers and monitoring could see a stale health status during an outage.
const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
app.use(
  [
    '/health',
    '/ready',
    '/metrics',
    '/version',
    `${API_PREFIX}/health/dependencies`,
    `${API_V1_PREFIX}/health/dependencies`,
    `${API_V2_PREFIX}/health/dependencies`,
  ],
  noStore,
);

app.get('/version', (_req, res) => {
  res.json(getVersionInfo());
});

app.get('/health', async (_req, res) => {
  const healthStatus: Record<string, 'ok' | 'error' | 'disabled'> = {};

  if (config.stellarHealthCheckEnabled) {
    const stellarOk = await stellarHealth();
    healthStatus.stellar = stellarOk ? 'ok' : 'error';
  } else {
    healthStatus.stellar = 'disabled';
  }

  healthStatus.db = await probeDb();

  const healthy = Object.values(healthStatus).every(
    (status) => status === 'ok' || status === 'disabled',
  );
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    healthStatus,
  });
});

export interface ProbeResult {
  status: 'ok' | 'unavailable' | 'disabled';
  /** Measured probe duration in milliseconds. Omitted for in-memory checks that do no I/O. */
  ms?: number;
  /** Current indexer lag in ledgers. Present only on the indexer probe. */
  lag?: number;
  /** Maximum allowed indexer lag before the probe is considered unavailable. Present only on the indexer probe. */
  maxLag?: number;
}

async function checkReadiness(): Promise<Record<string, ProbeResult>> {
  const [dbResult, ipfsResult, stellarResult, indexerResult] = await Promise.all([
    (async (): Promise<ProbeResult> => {
      const t0 = Date.now();
      const outcome = await probeDbWritable(config.readiness.timeouts.dbMs);
      return { status: outcome === 'ok' ? 'ok' : 'unavailable', ms: Date.now() - t0 };
    })(),

    // IPFS probe — Pinata connectivity
    (async (): Promise<ProbeResult> => {
      const t0 = Date.now();
      const outcome = await withTimeout(async () => {
        await checkHealth();
      }, config.readiness.timeouts.ipfsMs);
      return { status: outcome === 'ok' ? 'ok' : 'unavailable', ms: Date.now() - t0 };
    })(),

    // Stellar probe — RPC connectivity (can be disabled via config)
    (async (): Promise<ProbeResult> => {
      if (!config.stellarHealthCheckEnabled) {
        return { status: 'disabled', ms: 0 };
      }
      if (stellarBreaker.state === 'OPEN') {
        return { status: 'unavailable', ms: 0 };
      }
      const t0 = Date.now();
      const outcome = await withTimeout(async () => {
        const ok = await stellarHealth();
        if (!ok) throw new Error('stellar unhealthy');
      }, config.readiness.timeouts.stellarMs);
      return { status: outcome === 'ok' ? 'ok' : 'unavailable', ms: Date.now() - t0 };
    })(),
    (async (): Promise<ProbeResult> => {
      // If max lag is 0, the check is disabled
      if (config.readiness.maxLag === 0) return { status: 'disabled' };

      // During grace period, always report ok regardless of lag
      const uptimeMs = Date.now() - processStartTime;
      if (uptimeMs < config.readiness.gracePeriodMs)
        return { status: 'ok', lag: indexerLedgerLag, maxLag: config.readiness.maxLag };

      // After grace period, check if lag is within threshold
      const status = indexerLedgerLag <= config.readiness.maxLag ? 'ok' : 'unavailable';
      return { status, lag: indexerLedgerLag, maxLag: config.readiness.maxLag };
    })(),
  ]);

  const services: Record<string, ProbeResult> = {
    db: dbResult,
    ipfs: ipfsResult,
    stellar: stellarResult,
    indexer: indexerResult,
  };

  return services;
}

// ─── Shared readiness handler (#1576) ─────────────────────────────────────────
//
// A single handler serves both /ready and /health/readiness so they can never
// drift. Both paths get a createTimeout(5_000) guard; see docs/readiness-check.md
// for the rationale.
async function readinessHandler(req: express.Request, res: express.Response): Promise<void> {
  if (isDraining()) {
    res.status(503).json({ status: 'draining' });
    return;
  }
  const services = await checkReadiness();

  // Determine if pod should be ready based on critical dependencies only
  const criticalDeps = config.readinessCriticalDependencies;
  const allCriticalOk = Array.from(criticalDeps).every((dep) => {
    const probe = services[dep];
    return !probe || probe.status === 'ok' || probe.status === 'disabled';
  });

  res
    .status(allCriticalOk ? 200 : 503)
    .json({ status: allCriticalOk ? 'ok' : 'degraded', services });
}

app.get(['/ready', '/health/readiness'], createTimeout(5_000), readinessHandler);

// Kubernetes-style liveness and readiness probes
app.get('/health/liveness', createTimeout(5_000), (_req, res) => {
  res.json({ status: 'ok' });
});

// Operator-facing dependency health endpoint reporting version and latency per downstream (admin-gated)
app.get(
  [
    '/health/dependencies',
    `${API_PREFIX}/health/dependencies`,
    `${API_V1_PREFIX}/health/dependencies`,
    `${API_V2_PREFIX}/health/dependencies`,
  ],
  createTimeout(10_000),
  requireRole('admin'),
  getHealthDependencies,
);

// Prometheus scrape endpoint. Protected by optional bearer token and/or CIDR allowlist.
// Intentionally not rate-limited (standard scrape pattern).
app.get(
  '/metrics',
  metricsGuard,
  createMetricsHandler(
    () => indexerLedgerLag,
    () => 0,
    () => getStuckPendingPinsCount(),
    () => indexerLastSuccessAt,
    () => indexerPollFailuresTotal,
  ),
);

app.use('/auth', authRoutes);

// Authenticated, non-public responses (scout, admin, validator, API-key) must
// never be stored by shared proxies or browser caches. Handlers that already
// set their own Cache-Control (e.g. public player endpoints using ETags) are
// left untouched, and unauthenticated requests are skipped.
app.use(noStoreAuthenticated);

// API-Version and X-API-Version response headers are set globally by the
// apiVersion middleware (registered above, before route handlers).  Both
// headers always carry the same served-version value.  See
// src/middleware/apiVersion.ts for the version-determination logic.

// Mount API routes under both /api (backwards-compatible alias) and /api/v1
const prefixes = [API_PREFIX, API_V1_PREFIX];
for (const prefix of prefixes) {
  app.use(`${prefix}/docs`, docsRouter);
  app.use(`${prefix}/players`, playerRoutes);
  app.use(`${prefix}/scouts`, scoutRoutes);
  app.use(`${prefix}/validators`, validatorRoutes);
  app.use(`${prefix}/admin`, adminRoutes);
  app.use(`${prefix}/events`, eventsRoutes);
  app.use(`${prefix}/threads`, chatRoutes);
  app.use(`${prefix}/moderation`, moderationRoutes);
}

// /api/v2 routes — currently identical to v1 handlers; new v2-only routes added here
app.use(`${API_V2_PREFIX}/docs`, docsRouter);
app.use(`${API_V2_PREFIX}/players`, playerRoutesV2);
app.use(`${API_V2_PREFIX}/scouts`, scoutRoutesV2);
app.use(`${API_V2_PREFIX}/validators`, validatorRoutesV2);
app.use(`${API_V2_PREFIX}/admin`, adminRoutesV2);
app.use(`${API_V2_PREFIX}/events`, eventsRoutesV2);
// The v2-only demo route exists to exercise the parity allowlist; it must never
// be reachable in production (issue #1882).
if (process.env.NODE_ENV !== 'production') {
  app.use(`${API_V2_PREFIX}/versioning`, versioningDemoRoutesV2);
}

// Header-based v2 routing: when a client sends API-Version: 2 on an unversioned
// /api/ path, the versionRouting middleware records req.apiVersionOverride = 2 and
// the apiVersion middleware (registered above) picks that up to set both response
// headers to "2". The request is handled by the same v1 handler set (v2 is
// currently identical to v1).

// Mount the GraphQL endpoint alongside the REST API.
// Must be registered before the 404 catch-all.
mountGraphQL(app);

// Catch-all 404 handler for unmatched routes.
// Returns JSON so API clients never receive an HTML error page.
// Must be registered after all other routes and before the error handler.
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: 'Not Found',
    code: ErrorCode.NOT_FOUND,
    path: req.path,
    ...(req.correlationId !== undefined && { correlationId: req.correlationId }),
  });
});

app.use(errorHandler);

export default app;
