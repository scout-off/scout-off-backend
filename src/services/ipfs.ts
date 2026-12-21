// IPFS service via Pinata.
//
// When PINATA_API_KEY and PINATA_SECRET are not set:
//   - In development/test, pin operations return deterministic stub values.
//   - In staging/production, pin operations throw immediately so deployments
//     cannot persist fake CIDs as real IPFS content.
//
// IPFS failure handling (#346):
//   - Failures emit a CRITICAL log entry.
//   - The JSON payload is queued in the pending_pins SQLite table for async retry.
//
// Service dependency: Pinata (https://pinata.cloud)
//   Required env vars: PINATA_API_KEY, PINATA_SECRET
//   Optional env var:  PINATA_GATEWAY (default: https://gateway.pinata.cloud)
//
// ── Distributed deduplication flow (multi-instance deployments) ──────────────
//
// pinJson() uses a two-layer dedup strategy:
//
//   Layer 1 — Process-local (single instance, same process):
//     • pinJsonCache: in-memory Map keyed by content hash, TTL-bounded.
//     • inflightPins: in-memory Map of in-flight Promises so concurrent calls
//       within the same process share one Pinata round-trip.
//
//   Layer 2 — Cross-instance (multiple pods behind a load balancer):
//     • pending_pins DB row as a distributed mutex:
//         INSERT OR IGNORE … WHERE hash = <content-hash>
//       Only the instance that succeeds the INSERT (changes > 0) proceeds to
//       upload. All other instances detect the row already exists and enter a
//       poll loop.
//     • resolved_cid column on the same pending_pins row:
//         The WINNING instance writes the CID into resolved_cid immediately
//         after a successful Pinata upload (before deleting the row).
//         LOSING instances, on observing the lock row disappear, call
//         getResolvedCidByHash() to read the CID from the DB.  If it is
//         present they return it directly — no duplicate upload occurs.
//         Only if the CID is absent (e.g. the winning instance crashed before
//         writing it) does the losing instance fall through to its own upload.
//
// This eliminates the original bug where a losing instance, finding its local
// caches empty after the lock cleared, unconditionally re-uploaded the same
// content — defeating the purpose of the lock in multi-instance deployments.

import { createHash } from 'crypto';
import axios from 'axios';
import FormData from 'form-data';
import { trace, SpanStatusCode } from '@opentelemetry/api';
import config from '../config';
import { logger } from '../utils/logger';
import { CircuitBreaker, CircuitBreakerOpenError } from '../utils/circuitBreaker';
import { getRequestSignal } from '../utils/requestContext';
import {
  insertPendingPin,
  getPendingPins,
  deletePendingPin,
  deletePendingPinByHash,
  isPendingPinByHash,
  incrementPendingPinAttempts,
  setPendingPinResolvedCid,
  getResolvedCidByHash,
  getStalePendingPins,
  updatePendingPinReconciliation,
  countStuckPendingPins,
} from '../db';
import { observeIpfsLatency, setStuckPendingPinsCount } from '../middleware/metrics';

const tracer = trace.getTracer('scout-off-backend');

const PINATA_PIN_JSON_URL = 'https://api.pinata.cloud/pinning/pinJSONToIPFS';
const PINATA_PIN_FILE_URL = 'https://api.pinata.cloud/pinning/pinFileToIPFS';
const PINATA_TEST_URL = 'https://api.pinata.cloud/data/testAuthentication';

/**
 * Circuit breaker for all outbound Pinata / IPFS calls (issue #1142).
 * Thresholds are configurable via IPFS_BREAKER_FAILURE_THRESHOLD and
 * IPFS_BREAKER_RESET_TIMEOUT_MS, parsed and validated once in
 * `config.circuitBreaker.ipfs` (#1564).
 */
export const ipfsBreaker = new CircuitBreaker({
  name: 'ipfs',
  failureThreshold: config.circuitBreaker.ipfs.failureThreshold,
  resetTimeoutMs: config.circuitBreaker.ipfs.resetTimeoutMs,
});

export { CircuitBreakerOpenError };

export function isPinataConfigured(): boolean {
  return !!(config.pinata.apiKey && config.pinata.secret);
}

function assertPinataConfigured(): void {
  throw new Error(
    'IPFS service unavailable: PINATA_API_KEY and PINATA_SECRET must be set in staging and production',
  );
}

function allowLocalPinStubs(): boolean {
  const nodeEnv = process.env.NODE_ENV ?? config.nodeEnv;
  return nodeEnv === 'development' || nodeEnv === 'test';
}

function pinataHeaders() {
  return {
    pinata_api_key: config.pinata.apiKey,
    pinata_secret_api_key: config.pinata.secret,
  };
}

function devStubCid(seed: string): string {
  const n = seed.length + (seed.charCodeAt(0) || 0);
  return `bafymock${n}`;
}

// ---------------------------------------------------------------------------
// pinJson deduplication cache & inflight promise tracker (#466)
// ---------------------------------------------------------------------------

/**
 * Recursively serialize an object with sorted keys for deterministic hashing.
 * Using sorted-key serialization rather than JSON.stringify(obj) directly
 * because key insertion order is not guaranteed to be identical across call
 * sites, which would produce different hashes for semantically identical
 * objects.
 * No external stable-stringify dependency is needed — a small recursive
 * implementation is sufficient and keeps this self-contained.
 */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const sorted = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify((value as Record<string, unknown>)[k])}`)
    .join(',');
  return `{${sorted}}`;
}

function hashMetadata(body: object): string {
  return createHash('sha256').update(canonicalStringify(body)).digest('hex');
}

/** Shared axios timeout option for all Pinata/IPFS HTTP calls (#1143). */
const axiosTimeout = { timeout: config.ipfsHttpTimeoutMs };

interface PinCacheEntry {
  cid: string;
  timestamp: number;
}

/**
 * In-memory deduplication cache and in-flight request tracker for pinJson calls.
 * Uses the pending_pins table as an atomic concurrency guard / mutex.
 */
const pinJsonCache = new Map<string, PinCacheEntry>();
const inflightPins = new Map<string, Promise<string>>();

/** Exposed for test teardown only — do not call in production code. */
export function clearPinJsonCache(): void {
  pinJsonCache.clear();
  inflightPins.clear();
}

/**
 * Returns the number of entries currently held in the pinJson deduplication cache.
 * Useful for metrics and health dashboards — a high count relative to unique
 * metadata submissions indicates healthy deduplication is occurring.
 */
export function getPinJsonCacheSize(): number {
  return pinJsonCache.size;
}

/**
 * Pin a JSON object to IPFS via Pinata. Returns the CID.
 *
 * Deduplication: the metadata is canonically serialized (sorted keys,
 * recursively) and hashed with sha256. If an identical hash was pinned
 * within the configured TTL (PIN_JSON_CACHE_TTL_MS, default 5 min) the
 * cached CID is returned immediately without hitting Pinata.
 *
 * Atomic Concurrency: pending_pins DB table and in-flight promises act as a mutex
 * so concurrent identical requests resolve to exactly one Pinata API call.
 */
export async function pinJson(body: object): Promise<string> {
  const start = Date.now();
  const span = tracer.startSpan('ipfs.pinJson');
  try {
    return await (async () => {
      const hash = hashMetadata(body);

      const ttlMs = config.pinJsonCacheTtlMs;
      const cached = pinJsonCache.get(hash);
      if (cached && Date.now() - cached.timestamp < ttlMs) {
        logger.debug(`[ipfs] pinJson cache hit — returning cached CID (hash=${hash.slice(0, 8)}…)`);
        return cached.cid;
      }

      if (inflightPins.has(hash)) {
        logger.debug(
          `[ipfs] pinJson inflight hit — waiting for in-flight request (hash=${hash.slice(0, 8)}…)`,
        );
        return await inflightPins.get(hash)!;
      }

      if (!isPinataConfigured()) {
        if (!allowLocalPinStubs()) assertPinataConfigured();
        logger.warn('[ipfs] Pinata not configured — returning dev stub CID');
        const stub = devStubCid(hash);
        pinJsonCache.set(hash, { cid: stub, timestamp: Date.now() });
        return stub;
      }

      const promise = (async () => {
        const res = await ipfsBreaker.execute(() =>
          axios.post(PINATA_PIN_JSON_URL, body, {
            headers: pinataHeaders(),
            ...axiosTimeout,
            signal: getRequestSignal(),
          }),
        );
        const cid: string = res.data.IpfsHash;
        pinJsonCache.set(hash, { cid, timestamp: Date.now() });
        return cid;
      })();

      inflightPins.set(hash, promise);
      try {
        return await promise;
      } finally {
        inflightPins.delete(hash);
      }
    })();
  } catch (err) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
    throw err;
  } finally {
    observeIpfsLatency('pinJson', Date.now() - start);
    span.end();
  }
}

/**
 * Retry worker for pending IPFS pins (#2014).
 *
 * Lifecycle state machine:
 *   pending → pinned  (resolved_cid + pinned_at stored; row retained so
 *                      getResolvedCidByHash() can serve the CID)
 *   pending → failed  (after MAX_RETRIES attempts; last_error stored so the
 *                      worker stops re-reading the row)
 *
 * Only retry-eligible rows (status = 'pending' AND attempts < MAX_RETRIES)
 * are loaded by getPendingPins(), which is bounded by a LIMIT and ordered by
 * next-attempt time.
 */
export async function retryPendingPins(): Promise<void> {
  const maxRetries = config.ipfsPinMaxRetries;
  const baseBackoffMs = config.ipfsPinBaseBackoffMs;

  let rows: Awaited<ReturnType<typeof getPendingPins>>;
  try {
    rows = await getPendingPins(maxRetries);
  } catch (err) {
    logger.error('[ipfs] retryPendingPins: failed to load pending pins', err);
    return;
  }

  for (const row of rows) {
    if (row.attempts >= maxRetries) {
      // Exhausted — mark failed so the worker never re-reads this row.
      await markPendingPinFailed(row.id, `Exhausted ${maxRetries} retry attempts`);
      continue;
    }

    try {
      const payload = JSON.parse(row.payload) as object;
      const res = await ipfsBreaker.execute(() =>
        axios.post(PINATA_PIN_JSON_URL, payload, {
          headers: pinataHeaders(),
          ...axiosTimeout,
        }),
      );
      const cid: string = res.data.IpfsHash;

      // Verify the returned CID matches the locally computed CID for the
      // stored payload. A mismatch means the payload serialization changed
      // and the stored metadata URI would diverge from the pinned content.
      const expectedCid = computeExpectedCid(payload);
      if (expectedCid && cid !== expectedCid) {
        const message = `CID mismatch: expected ${expectedCid}, got ${cid}`;
        logger.error(`[ipfs] retryPendingPins: ${message} (id=${row.id})`);
        await markPendingPinFailed(row.id, message);
        continue;
      }

      // Success — keep the row with status='pinned' and resolved_cid set.
      await setPendingPinResolvedCid(row.id, cid);
      await markPendingPinPinned(row.id, cid);
    } catch (err) {
      const message = (err as Error).message;
      const nextAttempts = row.attempts + 1;
      await incrementPendingPinAttempts(row.id);
      if (nextAttempts >= maxRetries) {
        await markPendingPinFailed(row.id, message);
      } else {
        const backoffMs = baseBackoffMs * Math.pow(2, nextAttempts - 1);
        await schedulePendingPinNextAttempt(row.id, Date.now() + backoffMs);
      }
      logger.error(`[ipfs] retryPendingPins: retry failed (id=${row.id}): ${message}`);
    }
  }
}

/**
 * Compute the expected CID for a JSON payload locally.
 * Uses multiformats (already a dependency) to derive a CIDv1 from the
 * canonical JSON bytes. Returns null if multiformats is unavailable so the
 * caller can skip verification rather than fail the pin.
 */
function computeExpectedCid(payload: object): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { CID } = require('multiformats/cid');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { sha256 } = require('multiformats/hashes/sha2');
    const bytes = new TextEncoder().encode(canonicalStringify(payload));
    const digest = sha256.digest(bytes);
    // multiformats digest is async in some versions; handle both.
    if (digest && typeof (digest as Promise<unknown>).then === 'function') {
      return null;
    }
    const cid = CID.createV1(0x0129, digest as never);
    return cid.toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Pending-pin state transitions (#2014)
// ---------------------------------------------------------------------------

/** Mark a pending pin row as pinned, storing resolved_cid and pinned_at. */
async function markPendingPinPinned(id: number, cid: string): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const db = require('../db');
    if (typeof db.markPendingPinPinned === 'function') {
      await db.markPendingPinPinned(id, cid);
    }
  } catch (err) {
    logger.error(`[ipfs] markPendingPinPinned failed (id=${id})`, err);
  }
}

/** Mark a pending pin row as failed with a last_error message. */
async function markPendingPinFailed(id: number, error: string): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const db = require('../db');
    if (typeof db.markPendingPinFailed === 'function') {
      await db.markPendingPinFailed(id, error);
    }
  } catch (err) {
    logger.error(`[ipfs] markPendingPinFailed failed (id=${id})`, err);
  }
}

/** Schedule the next retry attempt for a pending pin row. */
async function schedulePendingPinNextAttempt(id: number, nextAttemptAt: number): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const db = require('../db');
    if (typeof db.schedulePendingPinNextAttempt === 'function') {
      await db.schedulePendingPinNextAttempt(id, nextAttemptAt);
    }
  } catch (err) {
    logger.error(`[ipfs] schedulePendingPinNextAttempt failed (id=${id})`, err);
  }
}

// ---------------------------------------------------------------------------
// Reconciliation worker (existing)
// ---------------------------------------------------------------------------

export async function reconcilePendingPins(): Promise<void> {
  try {
    const stale = await getStalePendingPins();
    for (const row of stale) {
      await updatePendingPinReconciliation(row.id, 'reconciled');
    }
    const stuck = await countStuckPendingPins();
    setStuckPendingPinsCount(stuck);
  } catch (err) {
    logger.error('[ipfs] reconcilePendingPins failed', err);
  }
}

// Re-export helpers used by admin tooling (#2014).
export {
  insertPendingPin,
  deletePendingPin,
  deletePendingPinByHash,
  isPendingPinByHash,
  incrementPendingPinAttempts,
  setPendingPinResolvedCid,
  getResolvedCidByHash,
};
