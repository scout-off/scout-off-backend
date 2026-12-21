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
   * HTTP 503 — The subscription contract is paused (emergency maintenance).
   * Client should: Retry after a delay; operations will resume when unpaused.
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
   * HTTP 409 — A request with the same Idempotency-Key is still being processed.
   * Client should: Retry after a short delay; reuse the same Idempotency-Key.
   */
  IN_PROGRESS: 'IN_PROGRESS',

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

  // ── Conditional requests / optimistic co

/* … truncated 4721 chars — edit only what you need near the top … */
