import { Router, type Request, type Response, type NextFunction } from 'express';
import {
  getSubscription,
  getUnlockedContacts,
  getContactDetails,
  unlockContact,
  getPaymentHistory,
  subscribe,
  renewSubscription,
  cancelSubscription,
  listTrialOffers,
  createTrialOffer,
  trialOfferSchema,
  unlockContactSchema,
  subscribeSchema,
  getScoutDashboard,
} from '../controllers/scoutController';
import { z } from 'zod';
import { validateBody } from '../middleware/validate';
import { SUBSCRIPTION_TIERS, MIN_DURATION_DAYS, MAX_DURATION_DAYS } from '../utils/contractErrors';
import { cancelTrialOfferHandler } from '../controllers/trialOfferController';
import { getScoutRecommendations } from '../controllers/scoutRecommendationsController';
import {
  putScoutNote,
  getScoutNoteHandler,
  listScoutNotesHandler,
  createPlayerNote,
  listPlayerNotes,
  updatePlayerNote,
  deletePlayerNote,
  upsertNoteSchema,
  getNoteContentSchema,
} from '../controllers/scoutNotesController';
import {
  issueApiKey,
  listApiKeys,
  revokeApiKey,
  rotateApiKey,
  updateApiKey,
  issueKeySchema,
  rotateKeySchema,
  updateKeySchema,
} from '../controllers/apiKeyController';
import {
  addBookmark,
  removeBookmark,
  updateBookmarkHandler,
  listBookmarks,
  createBookmarkFolder,
  listBookmarkFolders,
  deleteBookmarkFolderHandler,
  renameBookmarkFolderHandler,
  addBookmarkSchema,
  updateBookmarkSchema,
  createBookmarkFolderSchema,
  renameBookmarkFolderSchema,
} from '../controllers/scoutBookmarksController';
import {
  createSavedSearch,
  listSavedSearches,
  deleteSavedSearchHandler,
  updateSavedSearchHandler,
  runSavedSearch,
  createSavedSearchSchema,
  updateSavedSearchSchema,
} from '../controllers/scoutSavedSearchesController';
import {
  registerWebhook,
  listWebhooks,
  getWebhook,
  updateWebhook,
  deleteWebhook,
  testWebhook,
  registerWebhookSchema,
  updateWebhookSchema,
  reactivateWebhook,
  getScoutWebhookDeliveries,
} from '../controllers/webhookSubscriptionController';
import { requireFeatureFlag } from '../middleware/requireFeatureFlag';
import { FeatureFlags } from '../services/featureFlags';
import { requireRole, requireApiKeyScope } from '../middleware/auth';
import { requireWalletOwner } from '../middleware/requireOwner';
import { auditRead } from '../middleware/auditRead';
import { idempotency } from '../middleware/idempotency';
import { walletRateLimit } from '../middleware/rateLimit';
import { methodNotAllowed } from '../middleware/methodNotAllowed';
import { incLegacyScoutNotesCall } from '../middleware/metrics';
import { emptyBodySchema } from '../validators/emptyBody';
import config from '../config';

const router = Router();

/**
 * Request schema for POST/PUT /api/scouts/:wallet/subscribe (#2049).
 *
 * Mirrors the on-chain bounds enforced by `subscribe()` in
 * `contracts/subscription/src/lib.rs` so invalid tiers or durations are
 * rejected with 400 VALIDATION_ERROR before any transaction is signed:
 *   - tier: only the supported tiers (basic = 1, premium = 2)
 *   - duration: 1..=365 days
 */
const subscribeRequestSchema = z
  .object({
    tier: z.union([
      z.enum(SUBSCRIPTION_TIERS),
      z.literal(1),
      z.literal(2),
    ]),
    duration: z.number().int().min(MIN_DURATION_DAYS).max(MAX_DURATION_DAYS),
  })
  .strict();
=======
const router = Router();

/**
 * Stricter, purpose-tuned limit for the webhook test-delivery route (#1037):
 * unlike a normal write, each call makes the backend issue an outbound HTTP
 * request to a caller-supplied URL, so it's rate limited separately from —
 * and more tightly than — the shared default walletRateLimit() pool used by
 * the other scout write endpoints below.
 */
const webhookTestRateLimit = walletRateLimit({
  name: 'webhook-test',
  windowMs: config.webhookTestRateLimit.windowMs,
  max: config.webhookTestRateLimit.max,
});

/**
 * Dedicated per-wallet budget for the expensive scout read endpoints (#2067):
 * recommendations (scores up to 10k players on cache miss), saved-search run
 * (two player queries) and the dashboard (several unbounded queries plus a
 * Soroban simulation). Keyed by authenticated account (`wallet:<account>` or
 * `apikey:<id>`), so one wallet cannot exhaust another's budget from the same
 * IP. Runs after authentication so the account is available.
 */
const expensiveScoutReadRateLimit = walletRateLimit({
  name: 'scout-expensive-read',
  windowMs: config.scoutExpensiveRateLimit.windowMs,
  max: config.scoutExpensiveRateLimit.max,
});

/**
 * GET /api/scouts/:wallet/subscription
 *
 * Returns the active subscription status for a scout wallet.
 * Response includes a `gracePeriodActive` boolean field.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: { active, tier, expiresAt, remainingDays, gracePeriodActive } }
 * @response 401 { success: false, error: string } - Missing or invalid token
 * @auth Bearer (scout role required)
 */
router
  .route('/:wallet/subscription')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:subscription'),
    requireWalletOwner(),
    getSubscription,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * POST /api/scouts/:wallet/subscribe
 *
 * Purchase a new scout subscription.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { tier: 'basic' | 'premium', duration: number (1–365 days) }
 * @header Idempotency-Key {string} - Optional. Ensures safe retries: duplicate keys return
 *   the cached response for 24 hours without triggering a new on-chain transaction.
 * @response 201 { success: true, data: { transactionId, tier, expiresAt, status } }
 * @response 400 { success: false, error: string } - Invalid tier or duration
 * @response 402 { success: false, error: string } - Insufficient XLM balance
 * @response 403 { success: false, error: string } - Scout role required or wallet mismatch
 * @auth Bearer (scout role required)
 *
 * PUT /api/scouts/:wallet/subscribe
 *
 * Renew or create a subscription.
 * If an existing subscription exists, extends its expiry by `duration` days.
 * If no subscription exists, behaves like POST (creates a new one).
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { tier: 'basic' | 'premium', duration: number (1–365 days) }
 * @response 200 { success: true, data: { transactionId, tier, expiresAt, status } } - Renewal
 * @response 201 { success: true, data: { transactionId, tier, expiresAt, status } } - New subscription
 * @response 400 { success: false, error: string } - Invalid tier or duration
 * @response 402 { success: false, error: string } - Insufficient XLM balance
 * @response 403 { success: false, error: string } - Scout role required or wallet mismatch
 * @auth Bearer (scout role required)
 *
 * DELETE /api/scouts/:wallet/subscribe
 *
 * Cancel an active subscription. Records cancellation on-chain and locally.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: { transactionId, cancelledAt, wallet } }
 * @response 403 { success: false, error: string } - Scout role required or wallet mismatch
 * @response 404 { success: false, error: string } - No active subscription found
 * @auth Bearer (scout role required)
 */
router
  .route('/:wallet/subscribe')
  .post(
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:subscriptions'),
    walletRateLimit(),
    idempotency,
    validateBody(subscribeRequestSchema),
    subscribe,
  )
  .put(
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:subscriptions'),
    walletRateLimit(),
    validateBody(subscribeRequestSchema),
    renewSubscription,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:subscriptions'),
    cancelSubscription,
  )
  .all(methodNotAllowed(['POST', 'PUT', 'DELETE']));

/**
 * GET /api/scouts/:wallet/contacts
 *
 * List all players this scout has unlocked contact details for. Supports an
 * optional `?playerId=` filter to check a single player.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @query playerId {string} - Optional — restrict to a single player
 * @response 200 { success: true, data: Array<{ playerId, contact_status: 'unlocked', unlockedAt }> }
 * @response 401 { success: false, error: string } - Wallet mismatch or missing token
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/contacts')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:contacts'),
    requireWalletOwner(),
    getUnlockedContacts,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * GET /api/scouts/:wallet/contacts/:playerId
 *
 * Return full contact details for a player this scout has already unlocked.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @response 200 { success: true, data: ContactDetails }
 * @response 401 { success: false, error: string } - Wallet mismatch or missing token
 * @response 403 { success: false, error: string } - Contact not unlocked
 * @response 404 { success: false, error: string } - Player not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/contacts/:playerId')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:contacts'),
    requireWalletOwner({ validateAddress: false }),
    getContactDetails,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * POST /api/scouts/:wallet/contacts/:playerId/unlock
 *
 * Pay-to-contact XLM micro-fee flow (#761): the idempotency middleware is
 * configured with a request fingerprint (wallet + playerId) so replaying the
 * same Idempotency-Key with a materially different request is rejected with
 * 409 instead of reusing the cached response, and duplicate requests with the
 * same key never submit a second blockchain transaction. Already-unlocked
 * players are returned without a second charge (`alreadyUnlocked: true`).
 *
 * @summary Pay the XLM micro-fee to unlock a player's contact details.
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @response 200 { success: true, data: { alreadyUnlocked?: true, transactionId?, status?, ...ContactDetails } }
 * @response 400 { success: false, error: string } - Missing params or scout trying to unlock their own profile
 * @response 401 { success: false, error: string } - Wallet mismatch or missing token
 * @response 402 { success: false, error: string, code } - Payment failed (see PaymentError code)
 * @response 404 { success: false, error: string } - Player not found
 * @response 409 { success: false, error: string } - Idempotency key reused with a different request
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/contacts/:playerId/unlock')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:contacts'),
    walletRateLimit(),
    idempotency({
      requestFingerprint: (req) => `${req.params.wallet}:${req.params.playerId}`,
    }),
    validateBody(unlockContactSchema),
    unlockContact,
  )
  .all(methodNotAllowed(['POST']));

/**
 * GET /api/scouts/:wallet/payments
 *
 * Combined payment history (contact unlocks + subscription purchases),
 * newest first. Supports `from`/`to` (ISO date), `type`
 * ('contact_unlock'|'subscription'), pagination, and `format=csv` for a
 * downloadable export.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @query from {string} - Optional ISO date lower bound
 * @query to {string} - Optional ISO date upper bound
 * @query type {string} - Optional filter: 'contact_unlock' | 'subscription'
 * @query page {integer} - Default 1
 * @query pageSize {integer} - Default 50, max 100
 * @query format {string} - 'json' (default) | 'csv'
 * @response 200 { success: true, data: PaymentRecord[], total, page, pageSize } (or text/csv when format=csv)
 * @response 400 { success: false, error: string } - Invalid query parameters or dates
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/payments')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:payments'),
    requireWalletOwner(),
    getPaymentHistory,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * POST /api/scouts/:wallet/trial-offer
 *
 * DEPRECATED alias of POST /api/scouts/:wallet/trial-offers (#1034). It runs the
 * same handler, so it carries the same middleware chain — including walletRateLimit
 * and idempotency, which guard the on-chain submission this route now performs.
 *
 * @deprecated Use POST /api/scouts/:wallet/trial-offers instead.
 * Responses include the RFC 9745 Deprecation header, effective 2026-08-18.
 * @param wallet {string} - Scout's Stellar public key
 * @body { playerId: string, detailsUri: string }
 * @response 201 { success: true, data: { offerId, transactionId, scout, playerId, detailsUri, createdAt, tierPromoted: true, newTier: 3 } }
 * @response 400 { success: false, error: string } - Invalid body
 * @response 401 { success: false, error: string } - Wallet mismatch or missing token
 * @response 402 { success: false, error: string, code } - Scout lacks an active subscription or contact unlock for this player
 * @response 404 { success: false, error: string } - Player not found
 * @response 409 { success: false, error: string } - Idempotency key reused with a different request
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/trial-offer')
  .post(
    (_req, res, next) => {
      // RFC 9745 Structured Field Date: 2026-08-18.
      res.setHeader('Deprecation', '@1787011200');
      next();
    },
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:trial_offers'),
    walletRateLimit(),
    idempotency,
    validateBody(trialOfferSchema),
    createTrialOffer,
  )
  .all(methodNotAllowed(['POST']));

/**
 * GET /api/scouts/:wallet/trial-offers
 *
 * On-chain trial-offer event history submitted by this scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: TrialOfferEvent[] }
 * @response 403 { success: false, error: string } - Wallet mismatch (non-admin/non-owner)
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * POST /api/scouts/:wallet/trial-offers
 *
 * Canonical trial-offer submission (#285, #770): submits the offer on-chain,
 * indexes it locally by tx_hash, promotes the player's tier and broadcasts SSE.
 * The singular /trial-offer path above is a deprecated alias of this POST.
 * Distinct from the accept/reject workflow in trialOfferController.
 *
 * @summary Submit a trial offer on-chain and promote the player to Elite Tier.
 * @param wallet {string} - Scout's Stellar public key
 * @body { playerId: string, detailsUri: string }
 * @response 201 { success: true, data: { offerId, transactionId, scout, playerId, detailsUri, createdAt, tierPromoted: true, newTier: 3 } }
 * @response 400 { success: false, error: string } - Invalid body
 * @response 401 { success: false, error: string } - Wallet mismatch or missing token
 * @response 402 { success: false, error: string, code } - Scout lacks an active subscription or contact unlock for this player
 * @response 404 { success: false, error: string } - Player not found
 * @response 409 { success: false, error: string } - Idempotency key reused with a different request
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/trial-offers')
  .get(
    requireRole('scout', 'admin'),
    requireWalletOwner({ mismatchStatus: 401 }),
    requireApiKeyScope('read:trial_offers'),
    listTrialOffers,
  )
  .post(
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:trial_offers'),
    walletRateLimit(),
    idempotency,
    validateBody(trialOfferSchema),
    createTrialOffer,
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * DELETE /api/scouts/:wallet/trial-offers/:offerId
 *
 * Cancel (withdraw) a pending trial offer submitted by this scout.
 * Only the originating scout may cancel their own offer, and only while it is
 * still in 'pending' status — the player has not yet accepted or rejected it.
 *
 * After cancellation, the player's accept/reject attempts return 410 Gone.
 *
 * @param wallet  {string} - Scout's Stellar public key
 * @param offerId {string} - Trial offer ID to cancel
 * @response 200 { success: true, data: { offerId, status: 'cancelled', cancelledAt } }
 * @response 403 { success: false, error: string } - Wallet mismatch or offer belongs to another scout
 * @response 404 { success: false, error: string } - Trial offer not found
 * @response 409 { success: false, error: string } - Offer already accepted/rejected or already cancelled
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/trial-offers/:offerId')
  .delete(
    requireRole('scout'),
    requireWalletOwner({ validateAddress: false }),
    requireApiKeyScope('write:trial_offers'),
    cancelTrialOfferHandler,
  )
  .all(methodNotAllowed(['DELETE']));

/**
 * GET /api/scouts/:wallet/recommendations
 *
 * Weighted player recommendations derived from the scout's saved searches,
 * bookmarks, and past contact unlocks (falls back to top-tier players when
 * the scout has no history). Cursor-paginated; results cached 10 minutes.
 *
 * @summary Weighted, cursor-paginated player recommendations for this scout.
 * @param wallet {string} - Scout's Stellar public key
 * @query cursor {string} - Optional — last player_id of the previous page
 * @query pageSize {integer} - Optional — default 20
 * @response 200 { success: true, data: PlayerSummary[], nextCursor, meta: { preferredRegion, preferredPosition, minTier, totalCandidates } }
 * @response 400 { success: false, error: string } - Invalid query parameters
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/recommendations')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:recommendations'),
    requireWalletOwner(),
    expensiveScoutReadRateLimit,
    getScoutRecommendations,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

// ─── Private scout notes (#488) ───────────────────────────────────────────────
// DEPRECATED (#2074): the single-note routes below are superseded by the
// multi-note CRUD routes under /:wallet/players/:playerId/notes. They keep
// working but emit Deprecation/Sunset/Link headers and a usage metric.

/** RFC 9745 Structured Field Date: 2026-11-23 UTC. */
export const LEGACY_SCOUT_NOTES_DEPRECATION = '@1795392000';
/** Proposed migration deadline; update via a reviewed release plan before deployment. */
export const LEGACY_SCOUT_NOTES_SUNSET = 'Wed, 30 Jun 2027 00:00:00 GMT';

/** Send deprecation headers even when later auth, validation or caching denies the request. */
function legacyScoutNotesRoute(route: 'get_note' | 'put_note' | 'list_notes') {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.set('Deprecation', LEGACY_SCOUT_NOTES_DEPRECATION);
    res.set('Sunset', LEGACY_SCOUT_NOTES_SUNSET);
    res.set(
      'Link',
      `</api/scouts/${String(req.params.wallet)}/players/${String(req.params.playerId ?? '')}/notes>; rel="successor-version"`,
    );
    incLegacyScoutNotesCall(route);
    next();
  };
}

/**
 * PUT /api/scouts/:wallet/notes/:playerId
 * Create or update (upsert) a private note on a player profile.
 * Only the authoring scout can read or write their notes.
 *
 * @deprecated Use POST /api/scouts/:wallet/players/:playerId/notes instead.
 * Responses include the RFC 9745 Deprecation, Sunset and Link headers.
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @body { note: string } - 1-10 000 characters
 * @response 200 { success: true, data: { scout_wallet, player_id, note, updated_at } }
 * @response 400 { success: false, error: string } - Invalid or missing note
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/notes/:playerId
 * Retrieve the authenticated scout's note for a specific player.
 *
 * @deprecated Use GET /api/scouts/:wallet/players/:playerId/notes instead.
 * Responses include the RFC 9745 Deprecation, Sunset and Link headers.
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @response 200 { success: true, data: { scout_wallet, player_id, note, updated_at } }
 * @response 404 { success: false, error: string } - No note exists yet
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/notes/:playerId')
  .put(
    legacyScoutNotesRoute('put_note'),
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:notes'),
    validateBody(upsertNoteSchema),
    putScoutNote,
  )
  .get(
    legacyScoutNotesRoute('get_note'),
    requireRole('scout'),
    requireApiKeyScope('read:notes'),
    requireWalletOwner(),
    auditRead('scout_note', (req) => `${String(req.params.wallet)}/${String(req.params.playerId)}`),
    getScoutNoteHandler,
  )
  .all(methodNotAllowed(['PUT', 'GET', 'HEAD']));

/**
 * GET /api/scouts/:wallet/notes
 * List all private notes for the authenticated scout, ordered newest-first.
 *
 * @deprecated Use GET /api/scouts/:wallet/players/:playerId/notes per player instead.
 * Responses include the RFC 9745 Deprecation, Sunset and Link headers.
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: Array<{ scout_wallet, player_id, note, updated_at }> }
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/notes')
  .get(
    legacyScoutNotesRoute('list_notes'),
    requireRole('scout'),
    requireApiKeyScope('read:notes'),
    requireWalletOwner(),
    auditRead('scout_notes', (req) => String(req.params.wallet)),
    listScoutNotesHandler,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

// ─── Multi-note CRUD for scout-player notes ───────────────────────────────────

/**
 * POST /api/scouts/:wallet/players/:playerId/notes
 * Create a new private note for the authenticated scout on the given player.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @body { content: string } - 1-2 000 characters
 * @response 201 { success: true, data: { id, scout_wallet, player_id, content, created_at, updated_at } }
 * @response 400 { success: false, error: string } - Invalid or missing content
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/players/:playerId/notes
 * List all private notes for the scout-player pair, newest-first.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @response 200 { success: true, data: Array<{ id, scout_wallet, player_id, content, created_at, updated_at }> }
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/players/:playerId/notes')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:notes'),
    validateBody(getNoteContentSchema()),
    createPlayerNote,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:notes'),
    requireWalletOwner(),
    auditRead(
      'scout_player_notes',
      (req) => `${String(req.params.wallet)}/${String(req.params.playerId)}`,
    ),
    listPlayerNotes,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * PUT /api/scouts/:wallet/players/:playerId/notes/:noteId
 * Update a note's content. Returns 404 when not found or owned by another scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @param noteId {integer} - Note row ID
 * @body { content: string } - 1-2 000 characters
 * @response 200 { success: true, data: { id, scout_wallet, player_id, content, updated_at } }
 * @response 400 { success: false, error: string } - Invalid note id or content
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @response 404 { success: false, error: string } - Note not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/players/:playerId/notes/:noteId
 * Delete a note. Returns 404 when not found or owned by another scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @param noteId {integer} - Note row ID
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 400 { success: false, error: string } - Invalid note id
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @response 404 { success: false, error: string } - Note not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/players/:playerId/notes/:noteId')
  .put(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:notes'),
    validateBody(getNoteContentSchema()),
    updatePlayerNote,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:notes'),
    deletePlayerNote,
  )
  .all(methodNotAllowed(['PUT', 'DELETE']));

// ─── API key management (#490) ────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/api-keys
 * Issue a new API key for server-to-server integrations. Returns the plaintext
 * key exactly once; only a salted hash is persisted.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { label: string, scopes?: string[] } - Omitted scopes = legacy/unrestricted key
 * @response 201 { success: true, data: { id, key, label, created_at, scopes } }
 * @response 400 { success: false, error: string } - Invalid body or unknown scope
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/api-keys
 * List existing API keys (metadata + hash prefix only — no plaintext).
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: Array<{ id, label, key_prefix, created_at, last_used_at, revoked, revoked_at, scopes }> }
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/api-keys')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:api_keys'),
    validateBody(issueKeySchema),
    issueApiKey,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:api_keys'),
    requireWalletOwner(),
    auditRead('scout_api_keys', (req) => String(req.params.wallet)),
    listApiKeys,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * PATCH /api/scouts/:wallet/api-keys/:id
 * Update an API key's label and/or scopes in place. The secret is not
 * rotated, so there is nothing to redeploy. Scope changes may only narrow the
 * key's existing privileges: every requested scope must already be held.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - API key row ID
 * @body { label?: string, scopes?: string[] } - Omitted fields are left unchanged
 * @response 200 { success: true, data: { id, label, scopes } }
 * @response 400 { success: false, error: string } - Invalid body, unknown scope, or a scope that would widen access
 * @response 404 { success: false, error: string } - API key not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/api-keys/:id
 * Revoke an existing API key by its row id. Revoked keys are rejected by the
 * auth middleware on subsequent requests.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - API key row ID
 * @response 200 { success: true, data: { id, revoked: true } }
 * @response 400 { success: false, error: string } - Invalid id
 * @response 404 { success: false, error: string } - API key not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/api-keys/:id')
  .patch(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:api_keys'),
    validateBody(updateKeySchema),
    updateApiKey,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:api_keys'),
    revokeApiKey,
  )
  .all(methodNotAllowed(['PATCH', 'DELETE']));

/**
 * POST /api/scouts/:wallet/api-keys/:id/rotate
 * Atomically issue a replacement key and schedule the old one for revocation
 * after a grace period, instead of issuing and revoking as two separate,
 * non-atomic requests (#676). The replacement inherits the old key's label
 * and scopes. The old key keeps authenticating until `oldKey.revokesAt`.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - API key row ID to rotate
 * @body { gracePeriodSeconds?: number } - How long the old key stays valid (default 24h, max 7d); 0 revokes it immediately
 * @response 201 { success: true, data: { newKey: { id, key, label, created_at, scopes }, oldKey: { id, revokesAt } } }
 * @response 400 { success: false, error: string } - Invalid id or gracePeriodSeconds
 * @response 404 { success: false, error: string } - API key not found (or already revoked)
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/api-keys/:id/rotate')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:api_keys'),
    validateBody(rotateKeySchema),
    rotateApiKey,
  )
  .all(methodNotAllowed(['POST']));

// ─── Scout bookmarks (#487) ───────────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/bookmarks
 * Bookmark a player with optional folder and note. Idempotent — no error if already bookmarked.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { playerId: string, folderId?: number, note?: string }
 * @response 200 { success: true, data: { scout_wallet, player_id, folder_id, note, created_at } }
 * @response 400 { success: false, error: string } - Missing playerId
 * @response 404 { success: false, error: string } - Player or folder not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/bookmarks
 * List all bookmarked players with full profile summaries.
 * Supports ?folderId= query parameter to filter by folder.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @query folderId {integer|'none'} - Optional — restrict to one folder. Pass
 *   `folderId=none` (or `unfiled=true`) to list only bookmarks not in any
 *   folder (`folder_id IS NULL`). Any other non-numeric value returns 400.
 * @query unfiled {boolean} - Optional — `true` is equivalent to `folderId=none`
 * @response 200 { success: true, data: Array<PlayerSummary & { bookmarked_at, folder_id, note }> }
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/bookmarks')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    validateBody(addBookmarkSchema),
    addBookmark,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:bookmarks'),
    requireWalletOwner(),
    listBookmarks,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * PATCH /api/scouts/:wallet/bookmarks/:playerId
 * Move a bookmark between folders (or to root with `folderId: null`) and/or
 * edit or clear its note (`note: null`). `created_at` is preserved.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @body { folderId?: number | null, note?: string | null } - Omitted fields are left unchanged
 * @response 200 { success: true, data: { scout_wallet, player_id, folder_id, note, created_at } }
 * @response 400 { success: false, error: string } - Invalid body
 * @response 404 { success: false, error: string } - Bookmark or folder not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/bookmarks/:playerId
 * Remove a bookmark. Returns 404 when the bookmark does not exist.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param playerId {string} - Player's unique identifier (cuid2)
 * @response 200 { success: true, data: { removed: true, player_id } }
 * @response 404 { success: false, error: string } - Bookmark not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/bookmarks/:playerId')
  .patch(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    walletRateLimit(),
    idempotency({
      requestFingerprint: (req) => `${req.params.wallet}:${req.params.playerId}`,
    }),
    validateBody(updateBookmarkSchema),
    updateBookmarkHandler,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    removeBookmark,
  )
  .all(methodNotAllowed(['PATCH', 'DELETE']));

/**
 * POST /api/scouts/:wallet/bookmark-folders
 * Create a new bookmark folder.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { name: string }
 * @response 201 { success: true, data: { id, scout_wallet, name, created_at } }
 * @response 400 { success: false, error: string } - Missing/invalid name
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/bookmark-folders
 * List all bookmark folders with bookmark counts.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: Array<{ id, scout_wallet, name, created_at, bookmark_count }> }
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/bookmark-folders')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    validateBody(createBookmarkFolderSchema),
    createBookmarkFolder,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:bookmarks'),
    requireWalletOwner(),
    listBookmarkFolders,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * PATCH /api/scouts/:wallet/bookmark-folders/:folderId
 * Rename a bookmark folder owned by the authenticated scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param folderId {integer} - Bookmark folder row ID
 * @body { name: string }
 * @response 200 { success: true, data: { id, scout_wallet, name, created_at } }
 * @response 400 { success: false, error: string } - Invalid folderId or name
 * @response 404 { success: false, error: string } - Folder not found
 * @response 409 { success: false, error: string } - Name already in use
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/bookmark-folders/:folderId
 * Delete a bookmark folder and choose what happens to its bookmarks (#2080).
 * The folder deletion and the bookmark changes are applied in a single
 * transaction, so a failure leaves both the folder and its bookmarks intact.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param folderId {integer} - Bookmark folder row ID
 * @query mode {string} - 'move-to-root' (default) | 'delete-bookmarks' | 'move-to'
 *   - move-to-root: bookmarks are kept and moved to the root (folder_id = NULL)
 *   - delete-bookmarks: bookmarks in the folder are deleted with the folder
 *   - move-to: bookmarks are moved into `targetFolderId` (required for this mode)
 * @query targetFolderId {integer} - Destination folder ID; required when mode=move-to,
 *   must belong to the authenticated scout and differ from `folderId`
 * @response 200 { success: true, data: { removed: true, folderId, bookmarksMoved, bookmarksDeleted } }
 * @response 400 { success: false, error: string } - Invalid folderId, unknown mode, missing/invalid targetFolderId, or targetFolderId equals folderId
 * @response 404 { success: false, error: string } - Folder not found (or target folder not found / not owned by this scout)
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/bookmark-folders/:folderId')
  .patch(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    validateBody(renameBookmarkFolderSchema),
    renameBookmarkFolderHandler,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:bookmarks'),
    deleteBookmarkFolderHandler,
  )
  .all(methodNotAllowed(['PATCH', 'DELETE']));

// ─── Scout saved searches (#486) ──────────────────────────────────────────────

/**
 * POST /api/scouts/:wallet/saved-searches
 * Create a new named saved search.  The filter payload is validated against
 * the same Zod schema used by the live player-filter endpoint. Capped at 20
 * saved searches per scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { name: string, filters: { region?, position?, minTier? } }
 * @response 201 { success: true, data: { id, scout_wallet, name, filters, created_at } }
 * @response 400 { success: false, error: string } - Invalid request body
 * @response 403 { success: false, error: string } - Wallet mismatch or not the scout role
 * @response 422 { success: false, error: string } - Maximum of 20 saved searches per scout
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/saved-searches
 * List all saved searches for the authenticated scout, newest-first.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: Array<{ id, scout_wallet, name, filters, created_at }> }
 * @response 403 { success: false, error: string } - Wallet mismatch or not the scout role
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/saved-searches')
  .post(
    requireRole('scout'),
    requireApiKeyScope('write:saved_searches'),
    requireFeatureFlag(FeatureFlags.SAVED_SEARCHES),
    requireWalletOwner(),
    validateBody(createSavedSearchSchema),
    createSavedSearch,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:saved_searches'),
    requireFeatureFlag(FeatureFlags.SAVED_SEARCHES),
    requireWalletOwner(),
    listSavedSearches,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * PUT /api/scouts/:wallet/saved-searches/:id
 * Update a saved search's name and/or filters. Returns 404 when not found for this scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Row id of the saved search to update
 * @body { name?: string, filters?: { region?, position?, minTier? } }
 * @response 200 { success: true, data: { id, scout_wallet, name, filters, created_at } }
 * @response 400 { success: false, error: string } - Invalid id or request body
 * @response 403 { success: false, error: string } - Wallet mismatch or not the scout role
 * @response 404 { success: false, error: string } - Saved search not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/saved-searches/:id
 * Delete a saved search by its row id.
 * A scout cannot delete another scout's saved searches.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Row id of the saved search to delete
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 400 { success: false, error: string } - Invalid id
 * @response 403 { success: false, error: string } - Wallet mismatch or not the scout role
 * @response 404 { success: false, error: string } - Saved search not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/saved-searches/:id')
  .put(
    requireRole('scout'),
    requireApiKeyScope('write:saved_searches'),
    requireFeatureFlag(FeatureFlags.SAVED_SEARCHES),
    requireWalletOwner(),
    validateBody(updateSavedSearchSchema),
    updateSavedSearchHandler,
  )
  .delete(
    requireRole('scout'),
    requireApiKeyScope('write:saved_searches'),
    requireFeatureFlag(FeatureFlags.SAVED_SEARCHES),
    requireWalletOwner(),
    deleteSavedSearchHandler,
  )
  .all(methodNotAllowed(['PUT', 'DELETE']));

/**
 * GET /api/scouts/:wallet/saved-searches/:id/run
 * Execute a saved search and return matching players (paginated).
 * Returns 404 when the saved search does not exist for this scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Row id of the saved search to run
 * @query page {integer} - Default 1
 * @query pageSize {integer} - Default 20, max 100
 * @response 200 { success: true, data: { players: PlayerRow[], total, page, pageSize } }
 * @response 403 { success: false, error: string } - Wallet mismatch or not the scout role
 * @response 404 { success: false, error: string } - Saved search not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/saved-searches/:id/run')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:saved_searches'),
    requireFeatureFlag(FeatureFlags.SAVED_SEARCHES),
    requireWalletOwner(),
    expensiveScoutReadRateLimit,
    runSavedSearch,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

// ─── Webhook subscription management (#806) ───────────────────────────────────

/**
 * POST /api/scouts/:wallet/webhooks
 * Register a webhook URL. Generates a per-subscription HMAC secret returned
 * once in plaintext (AES-256-GCM encrypted at rest); subsequent GETs show a
 * masked value only.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @body { url: string, eventTypes?: ContractEventType[] }
 * @response 201 { success: true, data: { id, url, secret, eventTypes, createdAt } }
 * @response 400 { success: false, error: string } - Invalid URL or unknown event type
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * GET /api/scouts/:wallet/webhooks
 * List all active subscriptions (secrets masked — only the last 4 hex chars visible).
 *
 * Registration is subject to the default per-wallet rate limit (#1037).
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: Array<{ id, url, secret, eventTypes, createdAt }> }
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/webhooks')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:webhooks'),
    walletRateLimit(),
    validateBody(registerWebhookSchema),
    registerWebhook,
  )
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:webhooks'),
    requireWalletOwner(),
    listWebhooks,
  )
  .all(methodNotAllowed(['POST', 'GET', 'HEAD']));

/**
 * GET /api/scouts/:wallet/webhooks/:id
 * Fetch a single subscription. The signing secret is never returned; the
 * response includes the endpoint health fields from migration 038.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @response 200 { success: true, data: { id, url, eventTypes, createdAt, status, consecutiveFailures, lastFailureAt, lastSuccessAt, suspendedAt, suspendedReason } }
 * @response 400 { success: false, error: string } - Invalid subscription id
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * PATCH /api/scouts/:wallet/webhooks/:id
 * Update a subscription's URL and/or event filter. A replacement URL is
 * re-validated (HTTPS-only in production, no private IPs); `rotateSecret: true`
 * issues a fresh signing secret, returned in plaintext once.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @body { url?: string, eventTypes?: ContractEventType[], rotateSecret?: boolean }
 * @response 200 { success: true, data: { id, url, eventTypes, createdAt, status, consecutiveFailures, lastFailureAt, lastSuccessAt, suspendedAt, suspendedReason, secret? } }
 * @response 400 { success: false, error: string } - Invalid id, invalid body, or disallowed URL
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 *
 * DELETE /api/scouts/:wallet/webhooks/:id
 * Delete a subscription. Returns 404 when not found or owned by another scout.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @response 200 { success: true, data: { removed: true, id } }
 * @response 400 { success: false, error: string } - Invalid id
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/webhooks/:id')
  .get(requireRole('scout'), requireWalletOwner(), requireApiKeyScope('read:webhooks'), getWebhook)
  .patch(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:webhooks'),
    validateBody(updateWebhookSchema),
    updateWebhook,
  )
  .delete(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:webhooks'),
    deleteWebhook,
  )
  .all(methodNotAllowed(['GET', 'HEAD', 'PATCH', 'DELETE']));

/**
 * POST /api/scouts/:wallet/webhooks/:id/test
 * Send a test ping to the registered URL, signed with the subscription secret.
 * Returns 502 when the remote server does not respond with 2xx or is unreachable.
 *
 * Rate limited separately from — and more tightly than — other scout write
 * endpoints (#1037), since each call makes the backend issue an outbound
 * HTTP request to a caller-supplied URL. Default: 5 requests/minute per
 * wallet (WEBHOOK_TEST_RATE_LIMIT_MAX / WEBHOOK_TEST_RATE_LIMIT_WINDOW_MS).
 * Exceeding it returns 429 before any outbound request is attempted.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @response 200 { success: true, data: { id, url, statusCode } }
 * @response 400 { success: false, error: string } - Invalid subscription id
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @response 429 { success: false, error: string } - Webhook-test rate limit exceeded
 * @response 502 { success: false, error: string, data: { id, url, statusCode? } } - Remote server returned non-2xx or was unreachable
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/webhooks/:id/test')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:webhooks'),
    webhookTestRateLimit,
    validateBody(emptyBodySchema),
    testWebhook,
  )
  .all(methodNotAllowed(['POST']));

/**
 * POST /api/scouts/:wallet/webhooks/:id/reactivate
 * Reactivate a suspended webhook subscription (#1512). A test ping is sent
 * first and the subscription is reactivated only if it succeeds. Shares the
 * webhook-test rate limit because it also issues an outbound request.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @response 200 { success: true, data: { id, url, status: 'active' } }
 * @response 403 { success: false, error: string } - Wallet mismatch or subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @response 502 { success: false, error: string } - Test ping failed; subscription stays suspended
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/webhooks/:id/reactivate')
  .post(
    requireRole('scout'),
    requireWalletOwner(),
    requireApiKeyScope('write:webhooks'),
    webhookTestRateLimit,
    validateBody(emptyBodySchema),
    reactivateWebhook,
  )
  .all(methodNotAllowed(['POST']));

/**
 * GET /api/scouts/:wallet/webhooks/:id/deliveries
 * Paginated delivery history for a scout's own webhook subscription.
 * Scoped to the owning wallet; no payload or secret data is returned.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @param id {integer} - Webhook subscription row ID
 * @query status {string} - Optional. Filter by 'failed' or 'succeeded'
 * @query page {integer} - Default 1
 * @query pageSize {integer} - Default 20, max 100
 * @response 200 { success: true, data: DeliveryItem[], total, page, pageSize }
 * @response 400 { success: false, error: string } - Invalid params
 * @response 403 { success: false, error: string } - Subscription belongs to another scout
 * @response 404 { success: false, error: string } - Subscription not found
 * @auth Bearer (scout role required; wallet must match authenticated account)
 */
router
  .route('/:wallet/webhooks/:id/deliveries')
  .get(
    requireRole('scout'),
    requireApiKeyScope('read:webhooks'),
    requireWalletOwner(),
    getScoutWebhookDeliveries,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * GET /api/scouts/:wallet/dashboard
 *
 * Consolidated home-screen dashboard for a scout. Returns four independently
 * bounded sections in a single authenticated call:
 *   - subscription: current subscription status
 *   - contacts:     first 10 unlocked contacts (with `_links.full` for pagination)
 *   - bookmarks:    first 10 bookmarked players (with `_links.full` for pagination)
 *   - savedSearches: first 10 saved searches (with `_links.full` for pagination)
 *
 * Each section is fetched via the existing per-resource service functions —
 * no duplicated queries.
 *
 * @param wallet {string} - Scout's Stellar public key
 * @response 200 { success: true, data: { wallet, subscription, contacts, bookmarks, savedSearches } }
 * @response 401 { success: false, error: string } - Missing or invalid token
 * @response 403 { success: false, error: string } - Wallet mismatch
 * @auth Bearer (scout role required; own wallet or admin)
 */
router
  .route('/:wallet/dashboard')
  .get(
    requireRole('scout', 'admin'),
    requireApiKeyScope('read:dashboard'),
    requireWalletOwner(),
    expensiveScoutReadRateLimit,
    getScoutDashboard,
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

export default router;
