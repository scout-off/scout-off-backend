import fetch from 'node-fetch';
import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import http from 'http';
import https from 'https';
import {
  listWebhookSubscriptions,
  insertWebhookDeadLetter,
  insertWebhookDelivery,
  WebhookSubscription,
} from '../db';
import { logger } from '../utils/logger';
import {
  recordWebhookDelivery,
  incrementWebhookDeadLettersTotal,
  incrementWebhookCircuitOpenTotal,
} from '../middleware/metrics';
import { context, propagation, trace, SpanStatusCode } from '@opentelemetry/api';
import config from '../config';
import { getCorrelationId } from '../utils/requestContext';
import { getVersionInfo } from '../version';
import { CircuitBreakerOpenError } from '../utils/circuitBreaker';
import {
  CIRCUIT_OPEN_REASON,
  getWebhookBreaker,
  isSuspended,
  recordDeliveryFailure,
  recordDeliverySuccess,
} from './webhookHealth';

/**
 * Generate a unique, stable delivery identifier for a webhook event.
 * The ID is a UUID v4, generated once per logical delivery (first dispatch)
 * and carried through to every dead-letter replay so subscribers can
 * deduplicate.  The ID is included in the signed payload body, so swapping
 * it invalidates the HMAC.
 */
export function generateDeliveryId(): string {
  return crypto.randomUUID();
}

const tracer = trace.getTracer('scout-off-backend');

/**
 * SSRF-safe egress helpers.
 *
 * Webhook URLs are user-influenced, so every outbound connection must be
 * vetted at connect time: hostnames are resolved once, every resolved
 * address is checked against private/reserved ranges, and the connection is
 * pinned to the vetted IP via a custom `lookup` so DNS cannot be rebound
 * between validation and connect. Redirects are never followed and response
 * bodies are bounded.
 */
const MAX_RESPONSE_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 5_000;

function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const parts = address.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // RFC1918
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('ff')) return true; // multicast
    // IPv4-mapped IPv6 (::ffff:a.b.c.d)
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedAddress(mapped[1]);
    return false;
  }
  return true;
}

function isAllowlistedHost(hostname: string): boolean {
  if (process.env.NODE_ENV === 'production') return false;
  const allowlist = (process.env.EGRESS_ALLOWLIST ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return allowlist.includes(hostname.toLowerCase());
}

async function resolveAndVetHost(hostname: string): Promise<string> {
  if (isAllowlistedHost(hostname)) {
    return hostname;
  }
  const addresses = await dns.promises.lookup(hostname, { all: true });
  if (!addresses.length) {
    throw new Error(`Egress blocked: no addresses resolved for ${hostname}`);
  }
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      logger.warn('Blocked SSRF egress attempt', { hostname, address });
      throw new Error(`Egress blocked: ${hostname} resolved to disallowed address ${address}`);
    }
  }
  return addresses[0].address;
}

function createPinnedAgent(pinnedIp: string): http.Agent {
  const lookup: http.RequestOptions['lookup'] = (_hostname, _options, callback) => {
    // Always return the vetted IP so the connection cannot re-resolve.
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      pinnedIp,
      net.isIP(pinnedIp),
    );
  };
  return new http.Agent({ lookup, keepAlive: false });
}

function createPinnedHttpsAgent(pinnedIp: string): https.Agent {
  const lookup: http.RequestOptions['lookup'] = (_hostname, _options, callback) => {
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      pinnedIp,
      net.isIP(pinnedIp),
    );
  };
  return new https.Agent({ lookup, keepAlive: false });
}

type WebhookRetryOptions = {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** When provided, the raw JSON body is signed with HMAC-SHA256 using this secret. */
  secret?: string;
  /**
   * Per-attempt timeout in ms. An attempt that hasn't completed within this
   * window is aborted and treated as a failed attempt (proceeding to
   * retry/backoff or dead-lettering per the existing logic) instead of
   * hanging indefinitely on an unresponsive subscriber. Defaults to
   * config.webhook.timeoutMs.
   */
  timeoutMs?: number;
  /** Event type sent as the `X-Webhook-Event` header. */
  eventType?: string;
  /** Stable delivery id sent as the `X-Webhook-Delivery` header. */
  deliveryId?: string;
  /** Subscription whose current and previous secrets sign the delivery. */
  subscription?: WebhookSubscription;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Builds a versioned, multi-value signature header for webhook deliveries.
 *
 * Format: `t=<timestamp>,v1=<signature-current>,v1=<signature-previous>`
 *
 * This allows subscribers to verify against multiple secrets during rotation
 * (current + previous), supporting zero-downtime secret rotation.
 *
 * The legacy single `X-Webhook-Signature: sha256=<digest>` header is still
 * sent when `WEBHOOK_LEGACY_SIGNATURE=true` (default: true during deprecation
 * period) so existing receivers continue to work.
 *
 * @param rawBody - The exact JSON string that will be sent as the request body
 * @param currentSecret - The current HMAC secret
 * @param timestamp - Unix timestamp in seconds
 * @param previousSecret - Optional previous secret during rotation window
 * @param previousSecretExpiresAt - Optional expiry timestamp (epoch ms) for previous secret
 * @returns Object with `versioned` (new header value) and `legacy` (old header value) properties
 */
export function buildSignatureHeader(
  rawBody: string,
  currentSecret: string,
  timestamp: string,
  previousSecret?: string | null,
  previousSecretExpiresAt?: number | null,
): { versioned: string; legacy: string | null } {
  // Compute current signature (always)
  const currentSig = computeHmac(rawBody, currentSecret, timestamp);

  // Compute previous signature if rotation is active
  const previousSig = previousSecret ? computeHmac(rawBody, previousSecret, timestamp) : null;

  // Build versioned header
  let versioned = `t=${timestamp},v1=${currentSig}`;
  if (previousSig) {
    // Check if previous secret is still valid
    const isExpired = previousSecretExpiresAt ? Date.now() > previousSecretExpiresAt : false;
    if (!isExpired) {
      versioned += `,v1=${previousSig}`;
    }
  }

  // Build legacy header for backward compatibility
  const legacy = config.webhook?.enableLegacySignature !== false ? `sha256=${currentSig}` : null;

  return { versioned, legacy };
}

/**
 * Computes HMAC-SHA256 signature for webhook payload.
 *
 * @param rawBody - The exact JSON string that will be sent as the request body
 * @param secret - The HMAC secret
 * @param timestamp - Unix timestamp in seconds
 * @returns Hex-encoded HMAC digest
 */
function computeHmac(rawBody: string, secret: string, timestamp: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

/**
 * Computes the `X-Webhook-Signature` header value for a raw request body.
 *
 * Format: `sha256=<hex-encoded HMAC-SHA256 digest>`, computed over
 * `<timestamp>.<raw body>` using the subscriber's secret as the HMAC key.
 * The timestamp is Unix time in seconds and is sent separately in the
 * `X-Webhook-Timestamp` header.
 *
 * @deprecated Use buildSignatureHeader() instead. This function will be
 * removed once the versioned signature migration is complete.
 */
export function signWebhookPayload(rawBody: string, secret: string, timestamp: string): string {
  return `sha256=${computeHmac(rawBody, secret, timestamp)}`;
}

function parseRetryAfter(response: Awaited<ReturnType<typeof fetch>>): number | null {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter === null) return null;

  const value = retryAfter.trim();
  if (/^\d+$/.test(value)) {
    return Math.min(Number(value) * 1000, 2_147_483_647);
  }

  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? null : Math.min(Math.max(0, retryAt - Date.now()), 2_147_483_647);
}

/**
 * Executes a webhook POST with retry logic.
 * Uses full-jitter exponential backoff between attempts to avoid synchronized retries.
 * When `options.secret` is provided, signs the raw request body and attaches it as
 * the `X-Webhook-Signature` header. Always attaches a descriptive `User-Agent`
 * plus `X-Webhook-Event`/`X-Webhook-Delivery` headers when the corresponding
 * options are provided, so receivers can route and deduplicate without parsing
 * the body.
 */
export async function postWebhookWithRetry(
  url: string,
  payload: unknown,
  options: WebhookRetryOptions = {},
): Promise<void> {
  const span = tracer.startSpan('webhooks.postWithRetry', { attributes: { 'webhook.url': url } });
  try {
    const retries = options.retries ?? 3;
    const baseDelayMs = options.baseDelayMs ?? 500;
    const maxDelayMs = options.maxDelayMs ?? 5000;
    const timeoutMs = options.timeoutMs ?? config.webhook.timeoutMs;
    let lastError: unknown;

    // Serialize once so the signature is computed over the exact bytes sent.
    const rawBody = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `ScoutOff-Webhooks/${getVersionInfo().version}`,
    };
    if (options.eventType) {
      headers['X-Webhook-Event'] = options.eventType;
    }
    if (options.deliveryId) {
      headers['X-Webhook-Delivery'] = options.deliveryId;
    }

    for (let attempt = 1; attempt <= retries; attempt += 1) {
      span.setAttribute('webhook.attempt', attempt);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryAfterMs: number | null = null;
      try {
        const requestHeaders = { ...headers };
        propagation.inject(trace.setSpan(context.active(), span), requestHeaders);
        if (options.secret) {
          const timestamp = String(Math.floor(Date.now() / 1000));
          requestHeaders['X-Webhook-Timestamp'] = timestamp;
          // Use subscription's secret and any active previous_secret during rotation
          const subscription = options.subscription;
          const { versioned, legacy } = buildSignatureHeader(
            rawBody,
            options.secret,
            timestamp,
            subscription?.previous_secret,
            subscription?.previous_secret_expires_at,
          );
          requestHeaders['X-Webhook-Signature-Versioned'] = versioned;
          if (legacy) {
            requestHeaders['X-Webhook-Signature'] = legacy;
          }
        }

        // SSRF-safe egress: resolve once, vet every address, pin the connection.
        const parsedUrl = new URL(url);
        const pinnedIp = await resolveAndVetHost(parsedUrl.hostname);
        const agent =
          parsedUrl.protocol === 'https:'
            ? createPinnedHttpsAgent(pinnedIp)
            : createPinnedAgent(pinnedIp);

        const response = await fetch(url, {
          method: 'POST',
          headers: requestHeaders,
          body: rawBody,
          redirect: 'manual',
          agent,
          signal: controller.signal,
          timeout: CONNECT_TIMEOUT_MS,
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          logger.warn('Webhook redirect blocked', { url, status: response.status, location });
          throw new Error(`Webhook redirect not allowed (status ${response.status})`);
        }

        // Bound response body size; never buffer unbounded data.
        const contentLength = Number(response.headers.get('content-length') ?? '0');
        if (contentLength > MAX_RESPONSE_BYTES) {
          throw new Error(`Webhook response too large (${contentLength} bytes)`);
        }
        if (response.body) {
          let received = 0;
          for await (const chunk of response.body as AsyncIterable<Buffer>) {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) {
              throw new Error('Webhook response exceeded maximum size');
            }
          }
        }

        if (!response.ok) {
          retryAfterMs = parseRetryAfter(response);
          throw new Error(`Webhook delivery failed with status ${response.status}`);
        }

        recordWebhookDelivery('success');
        recordDeliverySuccess(url);
        return;
      } catch (err) {
        lastError = err;
        recordWebhookDelivery('failure');
        recordDeliveryFailure(url);
        if (attempt < retries) {
          const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
          const jittered = Math.floor(Math.random() * delay);
          await sleep(retryAfterMs ?? jittered);
        }
      } finally {
        clearTimeout(timer);
      }
    }

    logger.error('Webhook delivery exhausted retries', { url, error: lastError });
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw lastError instanceof Error ? lastError : new Error('Webhook delivery failed');
  } finally {
    span.end();
  }
}
