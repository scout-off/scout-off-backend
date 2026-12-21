import http from 'http';
import type { NextFunction, Request, Response } from 'express';
import { stopReadReplicas } from './db/read-replica';

/**
 * Testable graceful-shutdown implementation (#1538).
 *
 * The previous shutdown lived inside `startServer()` in `src/index.ts` and
 * awaited `server.close()`, which only resolves once *every* connection is
 * gone. A single slow request (`GET /admin/events/export` has a 120s timeout)
 * or a keep-alive client mid-request therefore consumed the whole
 * `SHUTDOWN_TIMEOUT_MS` budget, the force-exit timer fired, and Redis, the
 * database and the tracing SDK were never closed.
 *
 * The sequence implemented here is deadline-driven instead:
 *
 *   1. flip the draining flag (readiness → 503)                 [onDrainStart]
 *   2. optional pre-stop delay
 *   3. stop schedulers
 *   4. wait for in-flight background jobs (bounded)
 *   5. drain SSE sessions
 *   6. `server.close()` — stop accepting new connections
 *   7. wait for in-flight requests up to `requestDrainMs`
 *   8. `server.closeAllConnections()` — force-close stragglers
 *   9. close Redis, the database and tracing (reserved slice, always runs)
 *
 * Every wait is clamped to the same hard deadline, minus a fixed cleanup
 * reserve, so steps 6–8 can never starve step 9.
 */

export interface ShutdownLogger {
  info: (message: string, error?: unknown) => void;
  warn: (message: string, error?: unknown) => void;
  error: (message: string, error?: unknown) => void;
}

export interface ShutdownDeps {
  /** HTTP server returned by `app.listen()`. */
  server: http.Server;
  /** Overall shutdown budget in milliseconds. */
  timeoutMs: number;
  /** Sleep before draining so load balancers observe the 503. */
  preStopDelayMs?: number;
  /** Max time to wait for in-flight HTTP requests before force-closing. */
  requestDrainMs?: number;
  /** Max time to wait for in-flight background jobs. */
  jobDrainMs?: number;
  /** Slice of the budget reserved for Redis/DB/tracing cleanup. */
  cleanupReserveMs?: number;
  /** Flip the draining flag so readiness probes fail fast. */
  onDrainStart?: () => void;
  /** Clear every background scheduler interval/timeout. */
  stopSchedulers: () => void;
  /** Number of background jobs currently executing. */
  getInFlightJobs?: () => number;
  /** Number of HTTP requests currently in flight. */
  getInFlightRequests?: () => number;
  /** Send `session_ended` to every connected SSE client. */
  drainSse?: () => void;
  /** Close Redis clients and pub/sub subscribers. */
  closeRedis?: () => Promise<void>;
  /** Close the database driver. */
  closeDb?: () => Promise<void>;
  /** Flush and shut down the OpenTelemetry SDK. */
  shutdownTracing?: () => Promise<void>;
  logger?: ShutdownLogger;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Injectable sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export interface ShutdownResult {
  /** 0 when the drain and cleanup completed, 1 only when cleanup failed. */
  exitCode: 0 | 1;
  /** Wall-clock time spent shutting down. */
  durationMs: number;
  /** Whether any connections had to be force-closed. */
  forceClosedConnections: boolean;
  /** Names of cleanup steps that threw or exceeded their budget. */
  cleanupFailures: string[];
}

const DEFAULT_CLEANUP_RESERVE_MS = 2_000;
const DEFAULT_PRE_STOP_DELAY_MS = 0;
const POLL_INTERVAL_MS = 25;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    // Never keep the event loop alive just to finish a drain wait.
    timer.unref?.();
  });

/** Upper bound on how long `server.close()` may take after force-closing. */
const SERVER_CLOSE_GRACE_MS = 250;

// ── In-flight request tracking ───────────────────────────────────────────────

let inFlightRequests = 0;

/** Number of HTTP requests currently being served by this process. */
export function getInFlightRequestCount(): number {
  return inFlightRequests;
}

/** Resets the counter — only for tests that do not use a real server. */
export function resetInFlightRequestCountForTests(): void {
  inFlightRequests = 0;
}

/**
 * Counts a request as in flight until the response finishes or the client
 * disconnects. Mounted early in `src/app.ts` so every route (streams, exports,
 * keep-alive requests) is covered.
 */
export function trackInFlightRequest(_req: Request, res: Response, next: NextFunction): void {
  inFlightRequests += 1;
  let settled = false;
  const release = (): void => {
    if (settled) return;
    settled = true;
    inFlightRequests = Math.max(0, inFlightRequests - 1);
  };
  res.once('finish', release);
  res.once('close', release);
  next();
}

/**
 * While draining, ask clients not to reuse the socket for another request.
 * Without this, keep-alive clients keep re-opening requests against a server
 * that is trying to stop accepting them.
 */
export function drainAwareConnectionMiddleware(
  isDraining: () => boolean,
): (req: Request, res: Response, next: NextFunction) => void {
  return (_req, res, next) => {
    if (isDraining()) {
      res.setHeader('Connection', 'close');
    }
    next();
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

async function waitFor(
  predicate: () => boolean,
  deadline: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  while (!predicate() && now() < deadline) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

/** Resolves when `promise` settles or `ms` elapses, whichever is first. */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  sleep: (ms: number) => Promise<void>,
): Promise<T | undefined> {
  return Promise.race([promise, sleep(Math.max(0, ms)).then(() => undefined)]);
}

type CleanupOutcome =
  { status: 'ok' } | { status: 'timeout' } | { status: 'error'; error: unknown };

/**
 * Runs a cleanup step, bounding it by the remaining budget. A rejected
 * promise is caught here so a late rejection can never become an unhandled
 * rejection after the race resolves.
 */
async function runCleanupStep(
  run: () => Promise<void>,
  remainingMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<CleanupOutcome> {
  const work: Promise<CleanupOutcome> = run().then(
    () => ({ status: 'ok' as const }),
    (error: unknown) => ({ status: 'error' as const, error }),
  );
  const timeout: Promise<CleanupOutcome> = sleep(Math.max(1, remainingMs)).then(() => ({
    status: 'timeout' as const,
  }));
  return Promise.race([work, timeout]);
}

interface CleanupStep {
  name: string;
  run: () => Promise<void>;
}

// ── Main sequence ────────────────────────────────────────────────────────────

/**
 * Runs the full graceful-shutdown sequence. Never throws: cleanup failures are
 * collected in `cleanupFailures` and reflected in `exitCode`.
 */
export async function runShutdown(deps: ShutdownDeps): Promise<ShutdownResult> {
  const {
    server,
    timeoutMs,
    stopSchedulers,
    onDrainStart,
    drainSse,
    closeRedis,
    closeDb,
    shutdownTracing,
    logger,
    now = Date.now,
    sleep = defaultSleep,
  } = deps;

  const getInFlightJobs = deps.getInFlightJobs ?? (() => 0);
  const getInFlightRequests = deps.getInFlightRequests ?? getInFlightRequestCount;

  const start = now();
  const log: ShutdownLogger = logger ?? {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };

  // Clamp the configurable slices so a misconfiguration can never consume the
  // whole budget before cleanup is reached.
  const budget = Math.max(0, timeoutMs);
  const cleanupReserveMs = clamp(
    deps.cleanupReserveMs ?? DEFAULT_CLEANUP_RESERVE_MS,
    0,
    Math.floor(budget / 2),
  );
  const cleanupDeadline = start + Math.max(0, budget - cleanupReserveMs);

  // ── 1. Flip draining flag ────────────────────────────────────────────────
  try {
    onDrainStart?.();
  } catch (error) {
    log.warn('shutdown: onDrainStart threw', error);
  }

  // ── 2. Optional pre-stop delay ───────────────────────────────────────────
  const preStopDelayMs = clamp(
    deps.preStopDelayMs ?? DEFAULT_PRE_STOP_DELAY_MS,
    0,
    Math.max(0, cleanupDeadline - now()),
  );
  if (preStopDelayMs > 0) {
    await sleep(preStopDelayMs);
  }

  // ── 3. Stop schedulers ───────────────────────────────────────────────────
  try {
    stopSchedulers();
  } catch (error) {
    log.warn('shutdown: stopSchedulers threw', error);
  }

  // ── 4. Wait for in-flight background jobs ────────────────────────────────
  const jobDrainMs = clamp(
    deps.jobDrainMs ?? 0,
    0,
    Math.max(0, cleanupDeadline - now()),
  );
  if (jobDrainMs > 0) {
    await waitFor(() => getInFlightJobs() <= 0, now() + jobDrainMs, now, sleep);
  }

  // ── 5. Drain SSE sessions ────────────────────────────────────────────────
  try {
    drainSse?.();
  } catch (error) {
    log.warn('shutdown: drainSse threw', error);
  }

  // ── 6. Stop accepting new connections ────────────────────────────────────
  let forceClosedConnections = false;
  const closePromise = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  // ── 7. Wait for in-flight requests ───────────────────────────────────────
  const requestDrainMs = clamp(
    deps.requestDrainMs ?? 0,
    0,
    Math.max(0, cleanupDeadline - now()),
  );
  if (requestDrainMs > 0) {
    await waitFor(() => getInFlightRequests() <= 0, now() + requestDrainMs, now, sleep);
  }

  // ── 8. Force-close stragglers ────────────────────────────────────────────
  if (getInFlightRequests() > 0 || now() >= cleanupDeadline) {
    try {
      server.closeAllConnections?.();
      forceClosedConnections = true;
    } catch (error) {
      log.warn('shutdown: closeAllConnections threw', error);
    }
  }
  await withTimeout(closePromise, SERVER_CLOSE_GRACE_MS, sleep);

  // ── 9. Cleanup (reserved slice, always runs) ─────────────────────────────
  const cleanupFailures: string[] = [];
  const cleanupSteps: CleanupStep[] = [];

  if (closeRedis) {
    cleanupSteps.push({ name: 'redis', run: closeRedis });
  }
  // Close read-replica pools before the primary pool so replica connections
  // are released first during shutdown (#2004).
  cleanupSteps.push({
    name: 'readReplicas',
    run: async () => {
      stopReadReplicas();
    },
  });
  if (closeDb) {
    cleanupSteps.push({ name: 'db', run: closeDb });
  }
  if (shutdownTracing) {
    cleanupSteps.push({ name: 'tracing', run: shutdownTracing });
  }

  for (const step of cleanupSteps) {
    const remaining = Math.max(0, start + budget - now());
    const outcome = await runCleanupStep(step.run, remaining, sleep);
    if (outcome.status === 'error') {
      cleanupFailures.push(step.name);
      log.error(`shutdown: cleanup step "${step.name}" failed`, outcome.error);
    } else if (outcome.status === 'timeout') {
      cleanupFailures.push(step.name);
      log.error(`shutdown: cleanup step "${step.name}" timed out`);
    }
  }

  const durationMs = now() - start;
  return {
    exitCode: cleanupFailures.length > 0 ? 1 : 0,
    durationMs,
    forceClosedConnections,
    cleanupFailures,
  };
}
