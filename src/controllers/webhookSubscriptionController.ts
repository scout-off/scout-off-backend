/**
 * Webhook Subscription Management Controller (#806)
 *
 * Allows scouts to self-register, list, delete, and test webhook endpoints
 * for receiving event notifications. Each subscription is scoped to the
 * owning scout wallet; a scout cannot read or delete another scout's hooks.
 *
 * Secret handling:
 *  - Generated randomly (crypto.randomBytes(32)) on registration.
 *  - Encrypted at rest via webhookSecretCipher before DB storage.
 *  - Returned in plaintext exactly once (the 201 response).
 *  - Subsequent GET responses show a masked value: "sha256:****<last4>".
 */
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import net from 'net';
import {
  createWebhookSubscription,
  getWebhookSubscriptionsByScout,
  getWebhookSubscriptionById,
  deleteWebhookSubscription,
  updateWebhookSubscription,
  getWebhookDeliveries,
} from '../db';
import { decryptWebhookSecret } from '../utils/webhookSecretCipher';
import { signWebhookPayload, buildSignatureHeader } from '../services/webhooks';
import { reactivateAfterPing } from '../services/webhookHealth';
import { logAuditEvent } from '../services/audit';
import { isBlockedIp } from '../utils/safeFetch';
import { sendForbidden } from '../utils/authError';
import { logger } from '../utils/logger';
import config from '../config';
import type { ContractEventType } from '../types';
import { WebhookSubscriptionLimitError } from '../utils/scoutResourceLimits';
import { httpRequest } from '../utils/httpClient';
import { nowSeconds } from '../utils/time';

// ─── Known event types ────────────────────────────────────────────────────────

export const KNOWN_EVENT_TYPES: readonly ContractEventType[] = [
  'player_registered',
  'milestone_submitted',
  'milestone_approved',
  'scout_subscribed',
  'contact_unlocked',
  'trial_offer_logged',
  'trial_offer_accepted',
  'trial_offer_rejected',
  'fees_withdrawn',
] as const;

// ─── Validation schemas ───────────────────────────────────────────────────────

export const registerWebhookSchema = z
  .object({
    url: z
      .string()
      .url('url must be a valid HTTP/HTTPS URL')
      .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
        message: 'url must use http or https protocol',
      }),
    eventTypes: z
      .array(z.enum(KNOWN_EVENT_TYPES as [ContractEventType, ...ContractEventType[]]))
      .min(1, 'eventTypes must contain at least one event type')
      .optional(),
  })
  .strict();

export type RegisterWebhookRequest = z.infer<typeof registerWebhookSchema>;

/**
 * Strict partial of {@link registerWebhookSchema} for PATCH: the URL and event
 * filter are optional, and `rotateSecret` opts into issuing a fresh signing
 * secret (returned in plaintext exactly once).
 */
export const updateWebhookSchema = z
  .object({
    url: z
      .string()
      .url('url must be a valid HTTP/HTTPS URL')
      .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
        message: 'url must use http or https protocol',
      })
      .optional(),
    eventTypes: z
      .array(z.enum(KNOWN_EVENT_TYPES as [ContractEventType, ...ContractEventType[]]))
      .min(1, 'eventTypes must contain at least one event type')
      .optional(),
    rotateSecret: z.boolean().optional(),
  })
  .strict();

export type UpdateWebhookRequest = z.infer<typeof updateWebhookSchema>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * How long the pre-rotation signing secret keeps verifying deliveries after a
 * rotation (#686) — long enough for a subscriber to swap in the new secret.
 */
const WEBHOOK_SECRET_ROTATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Timeout for the outbound test ping sent by the test/reactivate endpoints.
 */
const WEBHOOK_TEST_TIMEOUT_MS = 10_000;

/**
 * SSRF guard for a caller-supplied webhook URL, mirroring the rules the
 * delivery path's SSRF-safe fetcher (utils/safeFetch.ts) enforces: HTTPS-only
 * in production, no embedded credentials, no path traversal, and no
 * loopback/private/reserved IP literals.
 *
 * Returns a human-readable rejection reason, or null when the URL is allowed.
 */
function webhookUrlRejectionReason(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return 'url must be a valid HTTP/HTTPS URL';
  }
  if (config.nodeEnv === 'production' && parsed.protocol !== 'https:') {
    return 'url must use https in production';
  }
  if (parsed.username || parsed.password) {
    return 'url must not include credentials';
  }
  if (rawUrl.includes('..')) {
    return 'url must not contain path traversal sequences';
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'url must not point to a loopback host';
  }
  if (net.isIP(host) && isBlockedIp(host)) {
    return 'url must not point to a private or reserved IP address';
  }
  return null;
}

/** Mask a plaintext secret for safe display in list responses. */
function maskSecret(plaintext: string): string {
  return `sha256:****${plaintext.slice(-4)}`;
}

function serializeSubscription(
  row: {
    id: number;
    url: string;
    secret: string;
    event_types: string | null;
    created_at: string;
    status?: string;
    consecutive_failures?: number;
    last_failure_at?: number | null;
    last_success_at?: number | null;
    suspended_at?: number | null;
    suspended_reason?: string | null;
  },
  opts: { revealSecret?: boolean; omitSecret?: boolean } = {},
) {
  const plaintext = decryptWebhookSecret(row.secret);
  return {
    id: row.id,
    url: row.url,
    ...(opts.omitSecret ? {} : { secret: opts.revealSecret ? plaintext : maskSecret(plaintext) }),
    eventTypes: row.event_types ? (JSON.parse(row.event_types) as string[]) : null,
    createdAt: row.created_at,
    status: row.status ?? 'active',
    consecutiveFailures: row.consecutive_failures ?? 0,
    lastFailureAt: row.last_failure_at ?? null,
    lastSuccessAt: row.last_success_at ?? null,
    suspendedAt: row.suspended_at ?? null,
    suspendedReason: row.suspended_reason ?? null,
  };
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/webhooks
 *
 * Register a new webhook endpoint. Generates a random HMAC signing secret,
 * returns it in plaintext exactly once. The secret is stored AES-256-GCM
 * encrypted and never returned again after this response.
 *
 * @body { url: string, eventTypes?: ContractEventType[] }
 * @response 201 { success: true, data: { id, url, secret, eventTypes, createdAt } }
 * @response 400 Invalid URL or unknown event type
 * @response 403 Wallet mismatch
 * @response 409 Scout webhook subscription limit reached
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function registerWebhook(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const parsed = registerWebhookSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? 'Invalid request body',
    });
    return;
  }

  const { url, eventTypes } = parsed.data;
  let subscription: ReturnType<typeof createWebhookSubscription>;
  try {
    subscription = createWebhookSubscription(
      url,
      undefined, // auto-generate secret
      req.params.wallet as string,
      eventTypes,
    );
  } catch (err) {
    if (err instanceof WebhookSubscriptionLimitError) {
      res.status(409).json({ success: false, error: err.message });
      return;
    }
    throw err;
  }

  logger.info({
    scout: req.params.wallet as string,
    subscriptionId: subscription.id,
    url,
    action: 'webhook_registered',
  });

  res.status(201).json({
    success: true,
    data: {
      id: subscription.id,
      url: subscription.url,
      secret: subscription.secret, // plaintext — returned only once
      eventTypes: subscription.event_types
        ? (JSON.parse(subscription.event_types) as string[])
        : null,
      createdAt: subscription.created_at,
    },
  });
}

/**
 * GET /api/scouts/:wallet/webhooks
 *
 * List all webhook subscriptions for the authenticated scout.
 * Secrets are masked — only the last 4 hex chars are visible.
 *
 * @response 200 { success: true, data: Array<{ id, url, secret (masked), eventTypes, createdAt, status, consecutiveFailures, lastFailureAt, lastSuccessAt, suspendedAt, suspendedReason }> }
 * @response 403 Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function listWebhooks(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const rows = getWebhookSubscriptionsByScout(req.params.wallet as string);

  res.json({
    success: true,
    data: rows.map((row) => serializeSubscription(row)),
  });
}

/**
 * GET /api/scouts/:wallet/webhooks/:id
 *
 * Fetch a single subscription. The signing secret is never returned — only
 * the non-sensitive fields plus the endpoint health recorded by migration 038
 * (status, consecutive failures, last success/failure and suspension detail).
 *
 * @response 200 { success: true, data: { id, url, eventTypes, createdAt, status, consecutiveFailures, lastFailureAt, lastSuccessAt, suspendedAt, suspendedReason } }
 * @response 400 { success: false, error: string } - Invalid subscription id
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function getWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid subscription id' });
      return;
    }

    const row = getWebhookSubscriptionById(id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Webhook subscription not found' });
      return;
    }

    // Ownership check: the subscription must belong to this scout
    if (row.scout_wallet !== (req.params.wallet as string)) {
      sendForbidden(res, 'Forbidden: subscription belongs to another scout');
      return;
    }

    res.json({ success: true, data: serializeSubscription(row, { omitSecret: true }) });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/scouts/:wallet/webhooks/:id
 *
 * Update a subscription's URL and/or event filter (`eventTypes`). A
 * replacement URL is re-validated against the same SSRF rules the delivery
 * path enforces (HTTPS-only in production, no private/reserved IPs). Pass
 * `rotateSecret: true` to also issue a fresh HMAC signing secret, returned in
 * plaintext exactly once; the previous secret keeps verifying deliveries until
 * the rotation window closes.
 *
 * @body { url?: string, eventTypes?: ContractEventType[], rotateSecret?: boolean }
 * @response 200 { success: true, data: { id, url, eventTypes, createdAt, status, consecutiveFailures, lastFailureAt, lastSuccessAt, suspendedAt, suspendedReason, secret? } }
 * @response 400 { success: false, error: string } - Invalid id, invalid body, or disallowed URL
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function updateWebhook(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid subscription id' });
      return;
    }

    const parsed = updateWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid request body',
      });
      return;
    }

    const wallet = req.params.wallet as string;
    const row = getWebhookSubscriptionById(id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Webhook subscription not found' });
      return;
    }

    // Ownership check: the subscription must belong to this scout
    if (row.scout_wallet !== wallet) {
      sendForbidden(res, 'Forbidden: subscription belongs to another scout');
      return;
    }

    const { url, eventTypes, rotateSecret } = parsed.data;

    // A replacement URL must pass the same SSRF guard the delivery path applies.
    if (url !== undefined) {
      const reason = webhookUrlRejectionReason(url);
      if (reason) {
        res.status(400).json({ success: false, error: reason });
        return;
      }
    }

    const updated = updateWebhookSubscription(id, wallet, {
      url,
      eventTypes,
      rotateSecret,
      previousSecretExpiresAt: rotateSecret
        ? String(Date.now() + WEBHOOK_SECRET_ROTATION_WINDOW_MS)
        : undefined,
    });
    if (!updated) {
      res.status(404).json({ success: false, error: 'Webhook subscription not found' });
      return;
    }

    if (url !== undefined && url !== row.url) {
      await logAuditEvent({
        action: 'webhook_url_updated',
        wallet,
        queryParams: { subscriptionId: id, previousUrl: row.url, newUrl: url },
        timestamp: new Date().toISOString(),
      }).catch(() => {});
    }

    logger.info({
      scout: wallet,
      subscriptionId: id,
      url: updated.row.url,
      action: 'webhook_updated',
    });

    const data: Record<string, unknown> = {
      ...serializeSubscription(updated.row, { omitSecret: true }),
    };
    if (updated.plaintextSecret) {
      data.secret = updated.plaintextSecret; // plaintext — returned only on rotation
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/scouts/:wallet/webhooks/:id
 *
 * Delete a webhook subscription. Scoped to the owning scout wallet — a scout
 * cannot delete another scout's subscriptions.
 *
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 403 Wallet mismatch
 * @response 404 Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function deleteWebhook(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid subscription id' });
    return;
  }

  const removed = deleteWebhookSubscription(id, req.params.wallet as string);
  if (!removed) {
    res.status(404).json({ success: false, error: 'Webhook subscription not found' });
    return;
  }

  logger.info({
    scout: req.params.wallet as string,
    subscriptionId: id,
    action: 'webhook_deleted',
  });

  res.json({ success: true, data: { removed: true, id } });
}

/**
 * POST /api/scouts/:wallet/webhooks/:id/test
 *
 * Send a test ping to the registered webhook URL.
 * Signs the payload with the subscription's HMAC secret.
 * Returns 200 if the remote server responds with 2xx; 502 otherwise.
 *
 * @response 200 { success: true, data: { id, url, statusCode } }
 * @response 400 Invalid subscription id
 * @response 403 Wallet mismatch or subscription belongs to another scout
 * @response 404 Subscription not found
 * @response 502 Remote server returned non-2xx or connection failed
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function testWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid subscription id' });
      return;
    }

    const row = getWebhookSubscriptionById(id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Webhook subscription not found' });
      return;
    }

    // Ownership check: the subscription must belong to this scout
    if (row.scout_wallet !== (req.params.wallet as string)) {
      sendForbidden(res, 'Forbidden: subscription belongs to another scout');
      return;
    }

    // Re-validate the stored URL against the SSRF guard before dialing out.
    const rejection = webhookUrlRejectionReason(row.url);
    if (rejection) {
      res.status(400).json({ success: false, error: rejection });
      return;
    }

    const payload = { event: 'test', timestamp: new Date().toISOString() };
    const rawBody = JSON.stringify(payload);
    const plainSecret = decryptWebhookSecret(row.secret);
    const timestamp = String(nowSeconds());
    const { versioned, legacy } = buildSignatureHeader(
      rawBody,
      plainSecret,
      timestamp,
      row.previous_secret ?? null,
      row.previous_secret_expires_at ? Number(row.previous_secret_expires_at) : null,
    );
    const signatureHeader = legacy ?? versioned;

    try {
      const response = await httpRequest(row.url, {
        method: 'POST',
        body: rawBody,
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': signatureHeader,
          // Also send the versioned header
          'X-Webhook-Signature-V1': versioned,
        },
        timeoutMs: WEBHOOK_TEST_TIMEOUT_MS,
        // Error statuses are reported to the scout below, not thrown.
        throwOnHttpError: false,
      });

      if (!response.ok) {
        res.status(502).json({
          success: false,
          error: `Remote server responded with status ${response.status}`,
          data: { id, url: row.url, statusCode: response.status },
        });
        return;
      }

      logger.info({
        scout: req.params.wallet as string,
        subscriptionId: id,
        url: row.url,
        action: 'webhook_test_sent',
      });

      res.json({
        success: true,
        data: { id, url: row.url, statusCode: response.status },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        success: false,
        error: `Failed to reach webhook URL: ${message}`,
        data: { id, url: row.url },
      });
    }
  } catch (err) {
    next(err);
  }
}

/**
 * Reactivate a suspended subscription after a successful test ping. Shared by
 * the owner and admin routes; `ownerWallet` is enforced only for the owner route.
 */
async function reactivate(
  req: Request,
  res: Response,
  next: NextFunction,
  ownerWallet: string | null,
): Promise<void> {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid subscription id' });
      return;
    }
    const row = getWebhookSubscriptionById(id);
    if (!row) {
      res.status(404).json({ success: false, error: 'Webhook subscription not found' });
      return;
    }
    if (ownerWallet !== null && row.scout_wallet !== ownerWallet) {
      sendForbidden(res, 'Forbidden: subscription belongs to another scout');
      return;
    }

    const actor = ownerWallet ?? (req.account as string | undefined) ?? 'admin';
    const result = await reactivateAfterPing(
      { ...row, secret: decryptWebhookSecret(row.secret) },
      actor,
    );
    if (!result.ok) {
      res.status(502).json({ success: false, error: result.error, data: { id, url: row.url } });
      return;
    }
    res.json({ success: true, data: { id, url: row.url, status: 'active' } });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/scouts/:wallet/webhooks/:id/reactivate
 *
 * Reactivate a suspended subscription. A test ping is sent first; the
 * subscription is reactivated only if it succeeds.
 *
 * @response 200 { success: true, data: { id, url, status: 'active' } }
 * @response 403 Wallet mismatch or subscription belongs to another scout
 * @response 404 Subscription not found
 * @response 502 Test ping failed; subscription stays suspended
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
export async function reactivateWebhook(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  return reactivate(req, res, next, req.params.wallet as string);
}

/**
 * POST /api/admin/webhooks/:id/reactivate
 * Admin equivalent of {@link reactivateWebhook} (no ownership check).
 */
export async function adminReactivateWebhook(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  return reactivate(req, res, next, null);
}

// ─── Helpers for delivery history ─────────────────────────────────────────────

/**
 * Redact internal hostnames and IP addresses from an error message, then
 * truncate to 200 characters. Prevents SSRF-sourced internal host/address
 * leakage in delivery error responses.
 */
function redactAndTruncate(msg: string): string {
  let result = msg
    // IPv4 addresses
    .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '[redacted]')
    // Hostnames ending in .internal, .local, or .cluster.local
    .replace(/\b[\w.-]+\.(?:internal|local|cluster\.local)\b/gi, '[redacted]');
  if (result.length > 200) {
    result = result.slice(0, 200);
  }
  return result;
}

/**
 * GET /api/scouts/:wallet/webhooks/:id/deliveries
 *
 * Paginated delivery-attempt history for a scout's own webhook subscription.
 * No secrets, headers, or payloads are exposed.
 *
 * @query status  Filter by 'failed' or 'succeeded' (optional)
 * @query page    1-based page number (default 1)
 * @query pageSize Results per page (default 20, max 100)
 * @response 200 { success: true, data: DeliveryItem[], total, page, pageSize }
 * @response 400 Invalid params
 * @response 403 Subscription belongs to another scout
 * @response 404 Subscription not found
 * @auth Bearer (scout role; wallet must match authenticated account)
 */
export async function getScoutWebhookDeliveries(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const id = parseInt(req.params.id as string, 10);
  if (isNaN(id)) {
    res.status(400).json({ success: false, error: 'Invalid subscription id' });
    return;
  }

  const subscription = getWebhookSubscriptionById(id);
  if (!subscription) {
    res.status(404).json({ success: false, error: 'Webhook subscription not found' });
    return;
  }

  if (subscription.scout_wallet !== (req.params.wallet as string)) {
    sendForbidden(res, 'Forbidden: subscription belongs to another scout');
    return;
  }

  // Map query status param to DB status value
  let dbStatus: 'success' | 'failure' | undefined;
  const rawStatus = req.query.status as string | undefined;
  if (rawStatus !== undefined) {
    if (rawStatus === 'failed') {
      dbStatus = 'failure';
    } else if (rawStatus === 'succeeded') {
      dbStatus = 'success';
    } else {
      res.status(400).json({ success: false, error: 'status must be "failed" or "succeeded"' });
      return;
    }
  }

  // Parse pagination params
  const rawPage = parseInt((req.query.page as string | undefined) ?? '1', 10);
  const page = isNaN(rawPage) || rawPage < 1 ? 1 : rawPage;

  const rawPageSize = parseInt((req.query.pageSize as string | undefined) ?? '20', 10);
  const pageSize =
    isNaN(rawPageSize) || rawPageSize < 1 ? 20 : rawPageSize > 100 ? 100 : rawPageSize;

  const { data: rows, total } = getWebhookDeliveries({
    subscriptionId: String(id),
    limit: pageSize,
    offset: (page - 1) * pageSize,
    status: dbStatus,
  });

  const data = rows.map((row) => ({
    deliveryId: row.delivery_id,
    eventType: row.event_type,
    createdAt: row.created_at,
    attempts: row.attempt_count,
    lastStatusCode: row.status_code ?? null,
    lastLatencyMs: row.latency_ms ?? null,
    lastError: row.error_message ? redactAndTruncate(row.error_message) : null,
    nextRetryAt: null,
    deadLettered: false,
  }));

  res.json({ success: true, data, total, page, pageSize });
}
