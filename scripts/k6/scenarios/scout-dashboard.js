import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

// Scenario-specific metrics
const dashboardDuration = new Trend('scout_dashboard_duration', true);
const dashboardErrors = new Counter('scout_dashboard_errors');
const dashboardErrorRate = new Rate('scout_dashboard_error_rate');

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const API_PREFIX = __ENV.API_PREFIX || '/api';

// Seeded scouts (see scripts/seed.ts). Wallets are rotated so the 10-minute
// dashboard cache misses on a predictable fraction of requests (cold cache).
const scouts = new SharedArray('seeded_scouts', function () {
  const raw = __ENV.SCOUT_WALLETS || '';
  if (raw.trim().length > 0) {
    return raw
      .split(',')
      .map((w) => w.trim())
      .filter((w) => w.length > 0)
      .map((wallet) => ({ wallet }));
  }
  // Fallback: deterministic placeholder wallets matching the seed script's
  // generated addresses. Override with SCOUT_WALLETS in CI.
  return [
    { wallet: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF' },
    { wallet: 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB222' },
    { wallet: 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC333' },
    { wallet: 'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD444' },
  ];
});

export const options = {
  scenarios: {
    scout_dashboard_warm: {
      executor: 'ramping-vus',
      exec: 'warmCache',
      startVUs: 1,
      stages: [
        { duration: '15s', target: 5 },
        { duration: '30s', target: 10 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '10s',
      tags: { scenario: 'scout_dashboard', cache: 'warm' },
    },
    scout_dashboard_cold: {
      executor: 'per-vu-iterations',
      exec: 'coldCache',
      vus: 5,
      iterations: 10,
      maxDuration: '2m',
      startTime: '15s',
      tags: { scenario: 'scout_dashboard', cache: 'cold' },
    },
  },
  thresholds: {
    'scout_dashboard_duration{scenario:scout_dashboard}': ['p(95)<800', 'p(99)<1500'],
    'scout_dashboard_error_rate{scenario:scout_dashboard}': ['rate<0.01'],
    'http_req_failed{scenario:scout_dashboard}': ['rate<0.01'],
  },
};

function authHeaders(token) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function login(wallet) {
  // Authenticate as the seeded scout. The auth scenario documents the same
  // challenge/verify flow; here we request a session token directly.
  const res = http.post(
    `${BASE_URL}${API_PREFIX}/auth/login`,
    JSON.stringify({ wallet }),
    {
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      tags: { scenario: 'scout_dashboard', step: 'login' },
    }
  );
  if (res.status !== 200) {
    dashboardErrors.add(1, { scenario: 'scout_dashboard', step: 'login' });
    dashboardErrorRate.add(1, { scenario: 'scout_dashboard' });
    return null;
  }
  try {
    const body = res.json();
    return body.token || body.accessToken || body.sessionToken || null;
  } catch (_e) {
    return null;
  }
}

function fetchDashboard(wallet, token, cacheTag) {
  const url = `${BASE_URL}${API_PREFIX}/scouts/${wallet}/dashboard`;
  const res = http.get(url, {
    headers: authHeaders(token),
    tags: {
      scenario: 'scout_dashboard',
      cache: cacheTag,
      endpoint: 'scout_dashboard',
    },
  });

  dashboardDuration.add(res.timings.duration, {
    scenario: 'scout_dashboard',
    cache: cacheTag,
  });

  const ok = check(res, {
    'dashboard status is 200': (r) => r.status === 200,
    'dashboard returns JSON': (r) => {
      try {
        const body = r.json();
        return body !== null && typeof body === 'object';
      } catch (_e) {
        return false;
      }
    },
  });

  if (!ok) {
    dashboardErrors.add(1, { scenario: 'scout_dashboard', cache: cacheTag });
    dashboardErrorRate.add(1, { scenario: 'scout_dashboard' });
  } else {
    dashboardErrorRate.add(0, { scenario: 'scout_dashboard' });
  }

  return res;
}

// Warm cache: reuse the same wallet repeatedly so the 10-minute cache serves
// subsequent requests without recomputing the dashboard.
export function warmCache() {
  const scout = scouts[0];
  const token = login(scout.wallet);
  if (!token) {
    sleep(1);
    return;
  }

  // Prime the cache, then measure warm hits.
  fetchDashboard(scout.wallet, token, 'warm');
  sleep(0.5);

  for (let i = 0; i < 3; i++) {
    fetchDashboard(scout.wallet, token, 'warm');
    sleep(0.5);
  }
}

// Cold cache: rotate through distinct wallets so each request misses the
// 10-minute cache and exercises the unbounded queries + Soroban RPC path.
export function coldCache() {
  const idx = (__VU + __ITER) % scouts.length;
  const scout = scouts[idx];
  const token = login(scout.wallet);
  if (!token) {
    sleep(1);
    return;
  }

  fetchDashboard(scout.wallet, token, 'cold');
  sleep(0.5);
}

export default function () {
  warmCache();
}
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>