/**
 * Machine-readable snake_case error codes for all API error responses.
 *
 * Usage:
 *   import { ErrorCode } from '../utils/errorCodes';
 *   res.status(400).json({ success: false, error: '...', code: ErrorCode.VALIDATION_ERROR });
 *
 * Existing PaymentError / FeeWithdrawalError codes are included so controllers
 * can reference them from one place.
 *
 * Each code includes a doc comment describing:
 *   - When the error occurs (HTTP status and trigger condition)
 *   - What the client should do (recommended action)
 */
export const ErrorCode = {
  // ── Generic ───────────────────────────────────────────────────────────────
  /**
   * HTTP 500 — An unexpected error occurred on the server.
   * Client should: Retry with exponential backoff; contact support if persists.
   */
  INTERNAL_SERVER_ERROR: 'INTERNAL_SERVER_ERROR',

  /**
   * HTTP 404 — The requested resource was not found.
   * Client should: Verify the resource ID/path is correct; check if it was deleted.
   */
  NOT_FOUND: 'NOT_FOUND',

  /**
   * HTTP 405 — The HTTP method is not allowed for this route.
   * Client should: Use one of the methods listed in the `Allow` response header.
   */
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',

  /**
   * HTTP 400 — Request validation failed (Zod schema, required fields, etc.).
   * Client should: Fix the request payload; check field names and types against API docs.
   */
  VALIDATION_ERROR: 'VALIDATION_ERROR',

  /**
   * HTTP 400 — Request body contains invalid JSON syntax (not parseable).
   * Client should: Verify JSON syntax; ensure Content-Type is application/json.
   */
  MALFORMED_JSON: 'MALFORMED_JSON',

  /**
   * HTTP 413 — Request body size exceeds the configured server limit.
   * Limits are configurable via env vars (see src/config.ts `bodyLimit`):
   *   - JSON_PAYLOAD_LIMIT (default 1 MB) — general JSON request bodies
   *   - UPLOAD_PAYLOAD_LIMIT (default 10 MB) — file upload routes
   *   - AUTH_PAYLOAD_LIMIT (default 100 KB) — auth routes
   * Client should: Reduce payload size; split into multiple requests if needed.
   * See BACKEND_API_DOCS.md and docs/API_DOCUMENTATION.md for details.
   */
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',

  /**
   * HTTP 429 — The client exceeded a request rate limit.
   * Client should: Wait for the duration in the `Retry-After` response header before retrying.
   */
  RATE_LIMITED: 'RATE_LIMITED',

  /**
   * HTTP 429 — The API key exceeded its per-window request rate limit.
   * Client should: Wait for the duration in the `Retry-After` response header before retrying.
   */
  API_KEY_RATE_LIMIT_EXCEEDED: 'API_KEY_RATE_LIMIT_EXCEEDED',

  /**
   * HTTP 429 — The API key exceeded its configured request quota.
   * Client should: Wait for the quota window to reset or request a higher quota.
   */
  API_KEY_QUOTA_EXCEEDED: 'API_KEY_QUOTA_EXCEEDED',

  /**
   * HTTP 409 — A request with the same Idempotency-Key is still being processed.
   * Client should: Retry after a short delay; reuse the same Idempotency-Key.
   */
  IN_PROGRESS: 'IN_PROGRESS',

  /**
   * HTTP 429 — The account has been temporarily locked after too many failed
   * SEP-10 token exchanges. Client should wait for the `Retry-After` duration.
   */
  AUTH_LOCKED: 'AUTH_LOCKED',

  /**
   * HTTP 415 — Request Content-Type is not supported (e.g., text/plain instead of application/json).
   * Client should: Set Content-Type: application/json in request headers.
   */
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',

  /**
   * HTTP 503 — The request exceeded REQUEST_TIMEOUT_MS and was aborted by the timeout middleware.
   * Client should: Retry with exponential backoff, reusing the same Idempotency-Key for mutating requests.
   */
  REQUEST_TIMEOUT: 'REQUEST_TIMEOUT',

  // ── Auth ──────────────────────────────────────────────────────────────────
  /**
   * HTTP 401 — Request lacks valid authentication (missing/invalid JWT or API key).
   * Client should: Provide a valid Bearer token or X-API-Key header; refresh expired tokens.
   */
  UNAUTHORIZED: 'UNAUTHORIZED',

  /**
   * HTTP 403 — Request is authenticated but lacks permission for this resource/action.
   * Client should: Verify your account role/scope; contact support to request access.
   */
  FORBIDDEN: 'FORBIDDEN',

  /**
   * HTTP 401 — JWT token is invalid (malformed, signed with wrong key, etc.).
   * Client should: Re-authenticate and obtain a fresh token.
   */
  TOKEN_INVALID: 'TOKEN_INVALID',

  /**
   * HTTP 401 — JWT token has expired.
   * Client should: Refresh the token or re-authenticate.
   */
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',

  /**
   * HTTP 502 — The SEP-10 client_domain's stellar.toml could not be fetched (#1514).
   * Client should: Check the wallet domain serves /.well-known/stellar.toml over HTTPS.
   */
  CLIENT_DOMAIN_TOML_FETCH_FAILED: 'CLIENT_DOMAIN_TOML_FETCH_FAILED',

  /**
   * HTTP 502 — The SEP-10 client_domain's stellar.toml has no valid SIGNING_KEY (#1514).
   * Client should: Publish a SIGNING_KEY (G... strkey) in the wallet's stellar.toml.
   */
  CLIENT_DOMAIN_SIGNING_KEY_MISSING: 'CLIENT_DOMAIN_SIGNING_KEY_MISSING',

  // ── Payment (preserve existing PaymentError codes) ────────────────────────
  /**
   * HTTP 402 / 400 — Account balance is insufficient to complete the payment.
   * Client should: Check account balance; deposit funds or reduce transaction amount.
   */
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',

  /**
   * HTTP 400 — The specified account does not exist or is invalid.
   * Client should: Verify the account identifier is valid and exists.
   */
  INVALID_ACCOUNT: 'INVALID_ACCOUNT',

  /**
   * HTTP 503 — A network error occurred (blockchain RPC unreachable, etc.).
   * Client should: Retry after a short delay; check if the blockchain is operational.
   */
  NETWORK_ERROR: 'NETWORK_ERROR',

  /**
   * HTTP 500 — A payment operation failed for an unknown reason.
   * Client should: Retry; if it persists, contact support with transaction details.
   */
  PAYMENT_UNKNOWN: 'UNKNOWN',

  // ── Fee withdrawal (preserve existing FeeWithdrawalError codes) ───────────
  /**
   * HTTP 400 — No accumulated fees are available to withdraw.
   * Client should: Check again after platform fees accrue from transactions.
   */
  NO_FEES: 'NO_FEES',

  /**
   * HTTP 400 — The withdrawal recipient address is invalid or not supported.
   * Client should: Verify the recipient wallet/account format.
   */
  INVALID_RECIPIENT: 'INVALID_RECIPIENT',

  /**
   * HTTP 503 — The target contract is paused (emergency maintenance), as tracked
   * from on-chain `pause` events (#2032). Write paths fail fast without RPC
   * submission; reads continue to work.
   * Client should: Wait for the duration in the `Retry-After` response header
   * before retrying; operations resume once the contract is unpaused.
   */
  CONTRACT_PAUSED: 'CONTRACT_PAUSED',

  // ── Subscription ──────────────────────────────────────────────────────────
  /**
   * HTTP 402 — Scout has no active subscription (required for this operation).
   * Maps to Soroban contract error code 8 (NotSubscribed).
   * Returned by cancel_subscription when the scout has no active subscription,
   * and by any access-guard that requires a live subscription.
   * Client should: Subscribe first via /api/scouts/:wallet/subscribe.
   */
  NOT_SUBSCRIBED: 'NOT_SUBSCRIBED',

  // ── Resource ──────────────────────────────────────────────────────────────
  /**
   * HTTP 404 — The specified player was not found (or is hidden from this user).
   * Client should: Verify the player_id is correct; check if the player is deactivated.
   */
  PLAYER_NOT_FOUND: 'PLAYER_NOT_FOUND',

  /**
   * HTTP 403 — An active subscription is required to perform this action.
   * Client should: Subscribe first via /api/scouts/:wallet/subscribe.
   */
  SUBSCRIPTION_REQUIRED: 'SUBSCRIPTION_REQUIRED',

  /**
   * HTTP 409 — A resource conflict occurred (duplicate key, state mismatch, etc.).
   * Client should: Check the current state; retry with updated data or a different key.
   */
  CONFLICT: 'CONFLICT',

  /**
   * HTTP 400 — The wallet/account in the request does not match the authenticated user.
   * Client should: Use your own wallet address in the request path.
   */
  WALLET_MISMATCH: 'WALLET_MISMATCH',

  /**
   * HTTP 403 — A requested feature is disabled (feature flag not enabled).
   * Client should: Contact support to enable the feature; check docs for availability.
   */
  FEATURE_DISABLED: 'FEATURE_DISABLED',

  // ── Documentation ──────────────────────────────────────────────────────────
  /**
   * HTTP 500 — The OpenAPI spec could not be loaded or parsed.
   * Client should: Retry later; contact support if it persists (server-side asset issue).
   */
  DOCS_UNAVAILABLE: 'DOCS_UNAVAILABLE',

  // ── Conditional requests / optimistic concurrency ─────────────────────────
  /**
   * HTTP 412 — An If-Match header was supplied but does not match the current resource version.
   * Occurs when a PUT/PATCH request includes an ETag that no longer matches (resource was updated).
   * Client should: Fetch the current resource, get the new ETag, and retry with the new ETag.
   */
  PRECONDITION_FAILED: 'PRECONDITION_FAILED',

  /**
   * HTTP 428 — Request requires an If-Match header (conditional request) that was not supplied.
   * Occurs on PUT/PATCH endpoints that demand optimistic locking.
   * Client should: Include the If-Match header with the current ETag from a prior GET request.
   */
  PRECONDITION_REQUIRED: 'PRECONDITION_REQUIRED',

  // ── Multi-sig administration ───────────────────────────────────────────────
  /**
   * HTTP 410 — A multi-sig admin action has expired and can no longer be approved.
   * Client should: Propose the action again to create a fresh request.
   */
  EXPIRED_ACTION: 'EXPIRED_ACTION',

  /**
   * HTTP 409 — A multi-sig admin action has already been executed.
   * Client should: Check the action status; cannot re-approve completed actions.
   */
  ACTION_EXECUTED: 'ACTION_EXECUTED',

  // ── Server-Sent Events ─────────────────────────────────────────────────────
  /**
   * HTTP 403 — The authenticated wallet is blocklisted and may not open an SSE stream.
   * Client should: Do not reconnect; contact support if you believe this is an error.
   */
  WALLET_BLOCKLISTED: 'WALLET_BLOCKLISTED',

  /**
   * HTTP 503 — The server has reached its SSE connection limit (SSE_MAX_CONNECTIONS).
   * Client should: Reconnect after the number of seconds given in the Retry-After header.
   */
  SSE_CAPACITY: 'SSE_CAPACITY',

  // ── Specific contract errors (#1530) ──────────────────────────────────────
  // These mirror the granular variants in contracts/shared/src/errors.rs.
  // See src/utils/contractErrors.ts for the full contract error table.

  /**
   * HTTP 409 — Not enough unsold tokens remain to fulfil the purchase.
   * Client should: Reduce the amount or choose another player token.
   */
  INSUFFICIENT_SUPPLY: 'INSUFFICIENT_SUPPLY',

  /**
   * HTTP 403 — The caller is not a registered validator.
   * Client should: Ask an admin to register the validator address on-chain.
   */
  VALIDATOR_NOT_REGISTERED: 'VALIDATOR_NOT_REGISTERED',

  /**
   * HTTP 403 — The validator was revoked and may no longer act.
   * Client should: Ask an admin to re-register the validator if appropriate.
   */
  VALIDATOR_REVOKED: 'VALIDATOR_REVOKED',

  /**
   * HTTP 404 — No validator is registered with the given wallet address.
   * Client should: Verify the wallet address is correct; list validators to
   * confirm the address was ever registered.
   */
  VALIDATOR_NOT_FOUND: 'VALIDATOR_NOT_FOUND',

  /**
   * HTTP 404 — No milestone exists with the requested id.
   * Client should: Verify the milestone id from the player's milestone list.
   */
  MILESTONE_NOT_FOUND: 'MILESTONE_NOT_FOUND',

  /**
   * HTTP 409 — The milestone has already been approved.
   * Client should: Treat the approval as successful; do not resubmit.
   */
  MILESTONE_ALREADY_APPROVED: 'MILESTONE_ALREADY_APPROVED',

  /**
   * HTTP 403 — A validator attempted to approve their own submission.
   * Client should: Have a different registered validator approve it.
   */
  SELF_APPROVAL_FORBIDDEN: 'SELF_APPROVAL_FORBIDDEN',

  /**
   * HTTP 402 — The scout's subscription expired before this operation.
   * Client should: Renew via /api/scouts/:wallet/subscribe and retry.
   */
  SUBSCRIPTION_EXPIRED: 'SUBSCRIPTION_EXPIRED',

  /**
   * HTTP 409 — The scout has already paid to contact this player.
   * Client should: Read the existing connection instead of paying again.
   */
  CONTACT_ALREADY_PAID: 'CONTACT_ALREADY_PAID',

  /**
   * HTTP 400 — The platform fee is outside the allowed 0–10 000 bps range.
   * Client should: Supply a fee between 0 and 10000 basis points.
   */
  FEE_BPS_OUT_OF_RANGE: 'FEE_BPS_OUT_OF_RANGE',

  /**
   * HTTP 404 — No connection exists for this scout and player.
   * Client should: Create the connection first.
   */
  CONNECTION_NOT_FOUND: 'CONNECTION_NOT_FOUND',

  /**
   * HTTP 409 — The connection is already closed.
   * Client should: Treat the close as successful; do not resubmit.
   */
  CONNECTION_ALREADY_CLOSED: 'CONNECTION_ALREADY_CLOSED',

  /**
   * HTTP 503 — The idempotency store is unreachable, so the request was not run.
   * Client should: Retry with the same Idempotency-Key after the Retry-After delay.
   */
  IDEMPOTENCY_STORE_UNAVAILABLE: 'IDEMPOTENCY_STORE_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * The single contract-error table now lives in `src/utils/contractErrors.ts`
 * (#1530), because it maps every discriminant to an ErrorCode, an HTTP status
 * and a client-facing message. Import `SOROBAN_ERROR_CODE_MAP` from there.
 */
