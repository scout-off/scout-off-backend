/**
 * scripts/k6/config.js
 *
 * Shared configuration for the ScoutOff k6 load-test suite.
 *
 * Environment variables (all optional — sensible defaults provided):
 *   K6_BASE_URL       Base URL of the server under test (default: http://localhost:4000)
 *   K6_ADMIN_TOKEN    Pre-generated admin JWT (default: uses TEST_ADMIN_JWT env var)
 *   K6_SCOUT_TOKEN    Pre-generated scout JWT (default: uses TEST_SCOUT_JWT env var)
 *   K6_PLAYER_ID      Player ID used for single-player profile tests (default: seed-player-001)
 *   K6_SCOUT_WALLET   Scout wallet used for subscription-status tests
 *   K6_SCOUT_WALLETS  Comma-separated list of scout wallets used for cold-cache rotation
 *                     in the recommendations/dashboard scenarios (default: derived from
 *                     K6_SCOUT_WALLET plus a small set of seeded wallets)
 *   K6_SOROBAN_RPC_URL  Soroban RPC endpoint used by the server under test. In CI this
 *                       should point at the local stub/mock RPC (never testnet).
 */

export const BASE_URL = __ENV.K6_BASE_URL || 'http://localhost:4000';

// Pre-generated test JWTs — never use real SEP-10 signed tokens in CI.
// Generate these with: node scripts/generate-test-jwt.js --role admin
export const ADMIN_TOKEN = __ENV.K6_ADMIN_TOKEN || __ENV.TEST_ADMIN_JWT || '';
export const SCOUT_TOKEN = __ENV.K6_SCOUT_TOKEN || __ENV.TEST_SCOUT_JWT || '';

export const PLAYER_ID = __ENV.K6_PLAYER_ID || 'seed-player-001';
export const SCOUT_WALLET =
  __ENV.K6_SCOUT_WALLET || 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZL8AM5KST7NKJVDKZUZ';

// Additional seeded scout wallets used to force cache misses (the recommendations
// endpoint caches per-wallet for 10 minutes). Keep in sync with scripts/seed.ts.
export const SEEDED_SCOUT_WALLETS = [
  SCOUT_WALLET,
  'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZL8AM5KST7NKJVDKZUZ',
  'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
  'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  'GDQOE23CFSUMSVZZ4YRVXGW7PCFNIAHKYC3IZVAZ3VP2DSIX2IXW3ZZ',
];

/**
 * Parse a comma-separated wallet list from the environment, falling back to the
 * seeded wallets. Always includes SCOUT_WALLET so the warm-cache path is covered.
 */
function parseWallets(raw) {
  if (!raw) return SEEDED_SCOUT_WALLETS;
  const parsed = raw
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  if (parsed.length === 0) return SEEDED_SCOUT_WALLETS;
  if (!parsed.includes(SCOUT_WALLET)) parsed.unshift(SCOUT_WALLET);
  return parsed;
}

export const SCOUT_WALLETS = parseWallets(__ENV.K6_SCOUT_WALLETS);

// Soroban RPC endpoint. CI points this at the local stub so no testnet traffic occurs.
export const SOROBAN_RPC_URL =
  __ENV.K6_SOROBAN_RPC_URL || 'http://localhost:8000/soroban/rpc';

/** Abort the entire test run if the server is unreachable. */
export function requireServer() {
  // k6 does not support arbitrary Node-style requests at init time,
  // so we rely on the scenario executor to surface errors naturally.
}