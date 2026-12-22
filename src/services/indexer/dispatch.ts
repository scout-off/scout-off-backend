/**
 * indexer/dispatch.ts
 *
 * Outbound delivery for indexed events (split out of services/indexer.ts).
 *
 * Two independent fan-outs live here, both triggered only after an event has
 * been persisted:
 *   - `broadcastIndexedEvent` pushes the event to in-process SSE subscribers
 *     (and Redis, when configured) via the event broadcaster.
 *   - `dispatchIndexerWebhooks` delivers the events that have registered
 *     webhooks (milestone_submitted / milestone_approved).
 *
 * Neither touches the database; failures are logged and never abort a batch.
 */

import { scValToNative } from '@stellar/stellar-sdk';
import type { Span } from '@opentelemetry/api';
import { normalizePayload } from './decode';
import { dispatchEventWebhook } from '../webhooks';
import { broadcaster } from '../eventBroadcaster';
import { withRestoredCorrelation } from '../txCorrelation';
import { logger } from '../../utils/logger';
import type { NormalizedIndexerEvent } from '../eventOrdering';
import { getSubscriptionProjection } from '../subscriptionProjection';

/** An indexed event queued for webhook delivery. */
export interface WebhookEvent {
  type: string;
  payload: unknown;
  txHash: string;
  ledger: number;
}

// ─── SSE broadcasting for indexed events ──────────────────────────────────────

/**
 * Track events that should be broadcast to SSE clients.
 * The indexer broadcasts only for newly inserted rows to avoid double delivery
 * when both a controller (e.g., scoutController) and the indexer emit the same
 * logical event. Controllers are responsible for broadcasting their own events;
 * the indexer only broadcasts events it persisted.
 *
 * Deduplication strategy:
 *   - The indexer broadcasts AFTER successful INSERT OR IGNORE (row counts as new).
 *   - Controllers broadcast when they successfully submit a transaction.
 *   - When a controller's transaction is also indexed, the indexer's broadcast
 *     is skipped (dedupe by tx_hash) — handled by the indexer not broadcasting
 *     to already-persisted events.
 *
 * Event types broadcast by the indexer (from contract events):
 *   - player_registered      (after insertOrUpdatePlayer succeeds)
 *   - milestone_submitted    (after insertPendingMilestone succeeds)
 *   - milestone_approved     (after updatePlayerProgress succeeds)
 *   - scout_subscribed       (after insertSubscription)
 *   - subscription_cancelled (after cancelSubscription)
 *   - contact_unlocked       (after insertContactUnlock)
 *   - trial_offer_logged     (after insertTrialOffer)
 *   - contract_paused        (pause event with paused = true)
 *   - contract_unpaused      (pause event with paused = false)
 *   - fees_withdrawn         (via admin webhook, not indexer)
 */
export function broadcastIndexedEvent(event: NormalizedIndexerEvent): void {
  const raw = event.raw as any;
  const type = raw.topic?.[0] ? (scValToNative(raw.topic[0]) as string) : '';
  const payload = normalizePayload(
    (raw.value ? (scValToNative(raw.value) as Record<string, unknown>) : {}) ?? {},
  );
  const txHash = event.txHash;
  const contractId = event.contractId ?? (raw.contractId as string | undefined) ?? null;

  // Determine if this event was newly inserted (dedupe by tx_hash)
  // For now, we broadcast all events from the indexer after successful indexing.
  // In a future enhancement, we could track which tx_hashes we've already
  // broadcast and skip those to avoid double delivery.

  // Only broadcast events we actually indexed (not from our own broadcast)
  switch (type) {
    case 'player_registered':
      broadcaster.broadcast({
        type: 'player_registered',
        payload: {
          player_id: payload.player_id,
          wallet: payload.wallet,
          position: payload.position,
          region: payload.region,
          metadata_uri: payload.metadata_uri,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    case 'milestone_submitted':
      broadcaster.broadcast({
        type: 'milestone_submitted',
        payload: {
          milestone_id: payload.milestone_id,
          player_id: payload.player_id,
          validator: payload.validator,
          milestone_type: payload.milestone_type,
          evidence_uri: payload.evidence_uri,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    case 'milestone_approved':
      broadcaster.broadcast({
        type: 'milestone_approved',
        payload: {
          player_id: payload.player_id,
          milestone_id: payload.milestone_id,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    case 'scout_subscribed': {
      // Canonical expiry comes from the subscription projection (ledger-based
      // expiry converted to Unix seconds at apply time), never from the raw
      // event payload.
      const projection = getSubscriptionProjection(
        String(payload.scout ?? ''),
        contractId,
      );
      broadcaster.broadcast({
        type: 'scout_subscribed',
        payload: {
          scout: payload.scout,
          tier: payload.tier,
          expires_at: projection?.subscription_expiry ?? null,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    }
    case 'pause': {
      const paused = Boolean(payload.paused);
      broadcaster.broadcast({
        type: paused ? 'contract_paused' : 'contract_unpaused',
        payload: {
          contract_id: contractId,
          paused,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    }
    case 'subscription_cancelled':
    case 'sub_cancelled':
      // Cancellation is private to the scout whose subscription was cancelled:
      // deliver to that wallet's SSE channel only.
      broadcaster.broadcast(
        {
          type: 'subscription_cancelled',
          payload: {
            scout: payload.scout,
            tier: payload.tier,
            cancelled_at: event.ledgerCloseTime ?? new Date().toISOString(),
            tx_hash: txHash,
            timestamp: new Date().toISOString(),
          },
        },
        { wallet: payload.scout as string | undefined },
      );
      break;
    case 'contact_unlocked':
      broadcaster.broadcast({
        type: 'contact_unlocked',
        payload: {
          scout: payload.scout,
          player_id: payload.player_id,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
    case 'trial_offer_logged':
      broadcaster.broadcast({
        type: 'trial_offer_logged',
        payload: {
          scout: payload.scout,
          player_id: payload.player_id,
          details_uri: payload.details_uri,
          tx_hash: txHash,
          timestamp: new Date().toISOString(),
        },
      });
      break;
  }
}

// ─── Webhook dispatch ─────────────────────────────────────────────────────────

/**
 * Deliver the collected webhook events, each inside its own restored-correlation
 * span so a webhook failure is traced back to the originating transaction.
 * A failing delivery is logged and swallowed — it must never abort the batch.
 */
export async function dispatchIndexerWebhooks(
  webhookEvents: WebhookEvent[],
  span: Span,
): Promise<void> {
  await Promise.all(
    webhookEvents.map(({ type, payload, txHash, ledger }) =>
      withRestoredCorrelation(
        txHash,
        'indexer.webhookDispatch',
        async () => {
          const eventType = type === 'pause' ? pauseEventType(payload) : type;
          const eventPayload =
            eventType === 'scout_subscribed'
              ? withCanonicalSubscriptionExpiry(payload)
              : eventType === 'contract_paused' || eventType === 'contract_unpaused'
                ? withPausePayload(payload)
                : payload;
          await dispatchEventWebhook(eventType, eventPayload);
        },
        span,
        { 'stellar.ledger': ledger, 'scoutoff.event_type': type },
      ).catch((err: unknown) => {
        logger.warn(
          `[indexer] webhook dispatch failed for ${type}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }),
    ),
  );
}

/** Map a raw `pause` event to its public webhook event type. */
function pauseEventType(payload: unknown): 'contract_paused' | 'contract_unpaused' {
  const paused = Boolean((payload as Record<string, unknown> | null)?.paused);
  return paused ? 'contract_paused' : 'contract_unpaused';
}

/** Replace any raw expiry with the canonical projection value for webhooks. */
function withCanonicalSubscriptionExpiry(payload: unknown): Record<string, unknown> {
  const base = (payload as Record<string, unknown> | null) ?? {};
  const scout = base.scout != null ? String(base.scout) : '';
  const contractId =
    base.contract_id != null ? String(base.contract_id) : null;
  const projection = getSubscriptionProjection(scout, contractId);
  const { subscription_expiry: _rawExpiry, ...rest } = base;
  return {
    ...rest,
    expires_at: projection?.subscription_expiry ?? null,
  };
}

/** Normalize the pause webhook payload to the public contract_paused/unpaused shape. */
function withPausePayload(payload: unknown): Record<string, unknown> {
  const base = (payload as Record<string, unknown> | null) ?? {};
  return {
    contract_id: base.contract_id ?? null,
    paused: Boolean(base.paused),
  };
}
