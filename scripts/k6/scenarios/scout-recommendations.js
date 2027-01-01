import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import { BASE_URL, K6_SCOUT_TOKEN, TEST_SCOUT_JWT, K6_SCOUT_WALLET } from '../config.js';

// Scenario-specific metrics so thresholds and ci-budgets.json can target them.
const recommendationsErrors = new Counter('scout_recommendations_errors');
const recommendationsDuration = new Trend('scout_recommendations_duration', true);

const SCENARIO = 'scout_recommendations';

// Seeded scout wallets used for the cold-cache phase. Each distinct wallet
// produces a different cache key, so rotating through them forces the
// 10-minute recommendations cache to miss.
const COLD_CACHE_WALLETS = new SharedArray('cold_cache_wallets', () => {
  const fromEnv = (__ENV.K6_COLD_CACHE_WALLETS || '')
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);

  if (fromEnv.length > 0) {
    return fromEnv;
  }

  // Fall back to a deterministic set of placeholder wallets so the scenario
  // still runs locally without extra configuration. These are not real
  // accounts; the API is expected to return an empty/404-ish payload for them
  // unless the seed data provides them.
  return Array.from(
    { length: 12 },
    (_, i) => `GCOLDWALLET${String(i).padStart(2, '0')}XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`,
  );
});

const WARM_WALLET = K6_SCOUT_WALLET || 'GWARMWALLETXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';

function authHeaders() {
  const token = TEST_SCOUT_JWT || K6_SCOUT_TOKEN;
  const headers = {
    Accept: 'application/json',
    'X-Scenario': SCENARIO,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function buildUrl(wallet, params) {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const base = `${BASE_URL}/api/scouts/${encodeURIComponent(wallet)}/recommendations`;
  return query ? `${base}?${query}` : base;
}

// Soroban RPC is stubbed/mocked by the API under test (see the other k6
// scenarios). We never call testnet from CI; if an RPC URL is configured we
// only assert it points at a local/mock host.
function assertRpcIsStubbed() {
  const rpcUrl = __ENV.SOROBAN_RPC_URL || '';
  if (!rpcUrl) return;
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(rpcUrl);
  if (!isLocal) {
    throw new Error(
      `Refusing to run scout-recommendations against non-local Soroban RPC (${rpcUrl}). ` +
        'Point SOROBAN_RPC_URL at a mock/stub or leave it unset.',
    );
  }
}

export const options = {
  scenarios: {
    // Warm cache: hammer a single wallet so the 10-minute cache stays hot.
    recommendations_warm_cache: {
      executor: 'constant-vus',
      vus: Number(__ENV.K6_WARM_VUS || 5),
      duration: __ENV.K6_WARM_DURATION || '30s',
      exec: 'warmCache',
      tags: { scenario: SCENARIO, cache: 'warm' },
    },
    // Cold cache: rotate wallets so each request misses the cache.
    recommendations_cold_cache: {
      executor: 'per-vu-iterations',
      vus: Number(__ENV.K6_COLD_VUS || 5),
      iterations: Number(__ENV.K6_COLD_ITERATIONS || 4),
      maxDuration: __ENV.K6_COLD_MAX_DURATION || '2m',
      exec: 'coldCache',
      startTime: __ENV.K6_COLD_START_TIME || '0s',
      tags: { scenario: SCENARIO, cache: 'cold' },
    },
  },
  thresholds: {
    // Budgets are also enforced in ci-budgets.json; these keep local runs honest.
    [`http_req_duration{scenario:${SCENARIO},cache:warm}`]: ['p(95)<800', 'p(99)<1500'],
    [`http_req_duration{scenario:${SCENARIO},cache:cold}`]: ['p(95)<2500', 'p(99)<4000'],
    [`http_req_failed{scenario:${SCENARIO}}`]: ['rate<0.01'],
    scout_recommendations_errors: ['count<1'],
  },
  tags: { scenario: SCENARIO },
};

export function setup() {
  assertRpcIsStubbed();
  return {
    warmWallet: WARM_WALLET,
    coldWallets: COLD_CACHE_WALLETS,
  };
}

function requestRecommendations(wallet, params, cacheTag) {
  const url = buildUrl(wallet, params);
  const res = http.get(url, {
    headers: authHeaders(),
    tags: { scenario: SCENARIO, cache: cacheTag, endpoint: 'scout_recommendations' },
  });

  recommendationsDuration.add(res.timings.duration, { cache: cacheTag });

  const ok = check(res, {
    'recommendations status is 200': (r) => r.status === 200,
    'recommendations body is JSON': (r) => {
      try {
        JSON.parse(r.body);
        return true;
      } catch (_e) {
        return false;
      }
    },
  });

  if (!ok) {
    recommendationsErrors.add(1, { cache: cacheTag, status: String(res.status) });
  }

  return res;
}

export function warmCache(data) {
  const wallet = data.warmWallet;
  // Vary pageSize/cursor across iterations while keeping the same wallet so
  // the underlying recommendation set stays cached.
  const pageSizes = [10, 25, 50];
  const pageSize = pageSizes[__ITER % pageSizes.length];
  const cursor = __ITER > 0 && __ITER % 2 === 0 ? `cursor-${__ITER}` : undefined;

  requestRecommendations(wallet, { pageSize, cursor }, 'warm');
  sleep(Number(__ENV.K6_WARM_SLEEP || 0.2));
}

export function coldCache(data) {
  const wallets = data.coldWallets;
  if (!wallets || wallets.length === 0) {
    return;
  }

  // Each VU/iteration picks a distinct wallet to force a cache miss.
  const index = (__VU * 31 + __ITER) % wallets.length;
  const wallet = wallets[index];

  const pageSizes = [10, 25, 50, 100];
  const pageSize = pageSizes[(__VU + __ITER) % pageSizes.length];
  const cursor = __ITER % 2 === 1 ? `cursor-${__VU}-${__ITER}` : undefined;

  requestRecommendations(wallet, { pageSize, cursor }, 'cold');
  sleep(Number(__ENV.K6_COLD_SLEEP || 0.5));
}

export default function () {
  // Default export is unused; named exec functions drive the scenarios.
}
