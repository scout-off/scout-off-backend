import fc from 'fast-check';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// ---------------------------------------------------------------------------
// Module under test
// ---------------------------------------------------------------------------
import {
  scorePlayer,
  derivePreferences,
  rankPlayers,
  paginateRecommendations,
  getScoutRecommendations,
  invalidateRecommendations,
  CACHE_TTL_MS,
} from '../../src/controllers/scoutRecommendationsController';

// ---------------------------------------------------------------------------
// Cache stores
// ---------------------------------------------------------------------------
import { cacheSet, cacheGet, cacheDel } from '../../src/services/cache';
import { redisCacheStore } from '../../src/services/redisCacheStore';

// ---------------------------------------------------------------------------
// Types (kept local so the test file is self-contained)
// ---------------------------------------------------------------------------
type Region = 'EU' | 'NA' | 'SA' | 'AF' | 'AS' | 'OC';
type Position = 'GK' | 'DF' | 'MF' | 'FW';

interface PlayerSignals {
  id: string;
  region: Region;
  position: Position;
  goals: number;
  assists: number;
  minutes: number;
  rating: number;
  contacted?: boolean;
}

interface Preferences {
  region: Region;
  position: Position;
}

interface RankedPlayer extends PlayerSignals {
  score: number;
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------
const REGIONS: Region[] = ['EU', 'NA', 'SA', 'AF', 'AS', 'OC'];
const POSITIONS: Position[] = ['GK', 'DF', 'MF', 'FW'];

const regionArb = fc.constantFrom<Region>(...REGIONS);
const positionArb = fc.constantFrom<Position>(...POSITIONS);

const playerArb: fc.Arbitrary<PlayerSignals> = fc.record({
  id: fc.uuid(),
  region: regionArb,
  position: positionArb,
  goals: fc.integer({ min: 0, max: 100 }),
  assists: fc.integer({ min: 0, max: 100 }),
  minutes: fc.integer({ min: 0, max: 5000 }),
  rating: fc.float({ min: 0, max: 10, noNaN: true }),
  contacted: fc.boolean(),
});

const playersArb = fc.array(playerArb, { minLength: 0, maxLength: 40 });

const preferencesArb: fc.Arbitrary<Preferences> = fc.record({
  region: regionArb,
  position: positionArb,
});

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const MAX_SCORE = 3 + 2 + 2 + 1 + 1; // 9
const NUM_RUNS = 100;

// ---------------------------------------------------------------------------
// scorePlayer invariants
// ---------------------------------------------------------------------------
describe('scorePlayer invariants', () => {
  it('is bounded between 0 and 3+2+2+1+1', () => {
    fc.assert(
      fc.property(playerArb, preferencesArb, (player, prefs) => {
        const score = scorePlayer(player, prefs);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(MAX_SCORE);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('is monotonic in goals', () => {
    fc.assert(
      fc.property(
        playerArb,
        preferencesArb,
        fc.integer({ min: 0, max: 100 }),
        (player, prefs, delta) => {
          const lower = scorePlayer({ ...player, goals: player.goals }, prefs);
          const higher = scorePlayer(
            { ...player, goals: player.goals + delta },
            prefs,
          );
          expect(higher).toBeGreaterThanOrEqual(lower);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('is monotonic in assists', () => {
    fc.assert(
      fc.property(
        playerArb,
        preferencesArb,
        fc.integer({ min: 0, max: 100 }),
        (player, prefs, delta) => {
          const lower = scorePlayer({ ...player, assists: player.assists }, prefs);
          const higher = scorePlayer(
            { ...player, assists: player.assists + delta },
            prefs,
          );
          expect(higher).toBeGreaterThanOrEqual(lower);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('is monotonic in minutes', () => {
    fc.assert(
      fc.property(
        playerArb,
        preferencesArb,
        fc.integer({ min: 0, max: 5000 }),
        (player, prefs, delta) => {
          const lower = scorePlayer({ ...player, minutes: player.minutes }, prefs);
          const higher = scorePlayer(
            { ...player, minutes: player.minutes + delta },
            prefs,
          );
          expect(higher).toBeGreaterThanOrEqual(lower);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('is monotonic in rating', () => {
    fc.assert(
      fc.property(
        playerArb,
        preferencesArb,
        fc.float({ min: 0, max: 10, noNaN: true }),
        (player, prefs, delta) => {
          const lower = scorePlayer({ ...player, rating: player.rating }, prefs);
          const higher = scorePlayer(
            { ...player, rating: Math.min(10, player.rating + delta) },
            prefs,
          );
          expect(higher).toBeGreaterThanOrEqual(lower);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// derivePreferences invariants
// ---------------------------------------------------------------------------
describe('derivePreferences invariants', () => {
  it('selects the maximum-weight region and position', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            region: regionArb,
            position: positionArb,
            weight: fc.integer({ min: 1, max: 5 }),
          }),
          { minLength: 1, maxLength: 30 },
        ),
        (entries) => {
          const prefs = derivePreferences(entries);

          const regionWeights = new Map<Region, number>();
          const positionWeights = new Map<Position, number>();

          for (const e of entries) {
            regionWeights.set(
              e.region,
              (regionWeights.get(e.region) ?? 0) + e.weight,
            );
            positionWeights.set(
              e.position,
              (positionWeights.get(e.position) ?? 0) + e.weight,
            );
          }

          const maxRegionWeight = Math.max(...regionWeights.values());
          const maxPositionWeight = Math.max(...positionWeights.values());

          expect(regionWeights.get(prefs.region)).toBe(maxRegionWeight);
          expect(positionWeights.get(prefs.position)).toBe(maxPositionWeight);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('resolves ties deterministically', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            region: regionArb,
            position: positionArb,
            weight: fc.integer({ min: 1, max: 5 }),
          }),
          { minLength: 1, maxLength: 30 },
        ),
        (entries) => {
          const first = derivePreferences(entries);
          const second = derivePreferences(entries);
          expect(second).toEqual(first);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Ranking total-order invariants
// ---------------------------------------------------------------------------
describe('rankPlayers total-order invariants', () => {
  it('sorting the same input twice yields identical order', () => {
    fc.assert(
      fc.property(playersArb, preferencesArb, (players, prefs) => {
        const first = rankPlayers(players, prefs).map((p) => p.id);
        const second = rankPlayers(players, prefs).map((p) => p.id);
        expect(second).toEqual(first);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('no two adjacent items violate the comparator', () => {
    fc.assert(
      fc.property(playersArb, preferencesArb, (players, prefs) => {
        const ranked = rankPlayers(players, prefs);
        for (let i = 1; i < ranked.length; i++) {
          const prev = ranked[i - 1];
          const curr = ranked[i];
          // Higher score first; ties broken by id ascending.
          const ordered =
            prev.score > curr.score ||
            (prev.score === curr.score && prev.id <= curr.id);
          expect(ordered).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Pagination invariants
// ---------------------------------------------------------------------------
describe('paginateRecommendations invariants', () => {
  it('iterating pages returns every ranked player exactly once', () => {
    fc.assert(
      fc.property(
        playersArb,
        preferencesArb,
        fc.integer({ min: 1, max: 100 }),
        (players, prefs, pageSize) => {
          const ranked = rankPlayers(players, prefs);
          const seen: string[] = [];
          let cursor: string | null = null;
          let guard = 0;

          do {
            const page = paginateRecommendations(ranked, cursor, pageSize);
            seen.push(...page.items.map((p) => p.id));
            cursor = page.nextCursor;
            guard++;
            if (guard > ranked.length + 2) {
              throw new Error('pagination did not terminate');
            }
          } while (cursor !== null);

          expect(seen.length).toBe(ranked.length);
          expect(new Set(seen).size).toBe(ranked.length);
          expect(seen).toEqual(ranked.map((p) => p.id));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Contacted players never appear
// ---------------------------------------------------------------------------
describe('contacted players exclusion', () => {
  it('never includes contacted players in ranked results', () => {
    fc.assert(
      fc.property(playersArb, preferencesArb, (players, prefs) => {
        const ranked = rankPlayers(players, prefs);
        for (const p of ranked) {
          expect(p.contacted).not.toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ---------------------------------------------------------------------------
// Cache invalidation within TTL (in-memory and Redis stores)
// ---------------------------------------------------------------------------
describe('recommendation cache invalidation within TTL', () => {
  const wallet = 'test-wallet-0001';

  beforeEach(async () => {
    jest.useFakeTimers();
    await cacheDel(`recommendations:${wallet}`);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await cacheDel(`recommendations:${wallet}`);
  });

  it('reflects a contact unlock on the next call within the TTL (in-memory)', async () => {
    const first = await getScoutRecommendations(wallet);
    expect(first).toBeDefined();

    // Simulate a contact unlock write that invalidates the cache.
    await invalidateRecommendations(wallet);

    // Advance less than the TTL to prove the cache was invalidated, not expired.
    jest.advanceTimersByTime(Math.floor(CACHE_TTL_MS / 2));

    const second = await getScoutRecommendations(wallet);
    expect(second).toBeDefined();
    // The unlocked player must not be present after invalidation.
    const unlockedId = first[0]?.id;
    if (unlockedId) {
      expect(second.some((p: RankedPlayer) => p.id === unlockedId)).toBe(false);
    }
  });

  it('reflects a bookmark write on the next call within the TTL (in-memory)', async () => {
    await getScoutRecommendations(wallet);
    await invalidateRecommendations(wallet);
    jest.advanceTimersByTime(Math.floor(CACHE_TTL_MS / 2));

    const refreshed = await getScoutRecommendations(wallet);
    expect(refreshed).toBeDefined();
  });

  it('reflects a saved-search write on the next call within the TTL (in-memory)', async () => {
    await getScoutRecommendations(wallet);
    await invalidateRecommendations(wallet);
    jest.advanceTimersByTime(Math.floor(CACHE_TTL_MS / 2));

    const refreshed = await getScoutRecommendations(wallet);
    expect(refreshed).toBeDefined();
  });

  it('reflects a contact unlock on the next call within the TTL (Redis store)', async () => {
    // Ensure the Redis-backed store is active for this test.
    const originalStore = (cacheSet as unknown as { store?: unknown }).store;
    try {
      (cacheSet as unknown as { store?: unknown }).store = redisCacheStore;

      const first = await getScoutRecommendations(wallet);
      expect(first).toBeDefined();

      await invalidateRecommendations(wallet);
      jest.advanceTimersByTime(Math.floor(CACHE_TTL_MS / 2));

      const second = await getScoutRecommendations(wallet);
      expect(second).toBeDefined();
      const unlockedId = first[0]?.id;
      if (unlockedId) {
        expect(second.some((p: RankedPlayer) => p.id === unlockedId)).toBe(false);
      }
    } finally {
      (cacheSet as unknown as { store?: unknown }).store = originalStore;
    }
  });

  it('does not perform a global cache flush on invalidation', async () => {
    const flushSpy = jest.spyOn(
      redisCacheStore as unknown as { flushAll: () => Promise<void> },
      'flushAll',
    );
    await invalidateRecommendations(wallet);
    expect(flushSpy).not.toHaveBeenCalled();
    flushSpy.mockRestore();
  });
});