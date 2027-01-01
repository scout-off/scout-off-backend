import fc from 'fast-check';
import {
  applyPagination,
  buildRecommendations,
  compareScoredPlayers,
  derivePreferences,
  MAX_SCORE,
  scorePlayer,
  type ScoredPlayer,
  type ScoutPreferences,
} from '../../src/controllers/scoutRecommendationsController';
import type { PlayerRow, SavedSearchRow } from '../../src/db';
import * as db from '../../src/db';

jest.mock('../../src/db', () => ({
  getSavedSearchesByScout: jest.fn(),
  getBookmarkedPlayerAttributes: jest.fn(),
  getContactUnlocksByScout: jest.fn(),
  queryPlayers: jest.fn(),
  queryEvents: jest.fn(() => []),
}));

const REGIONS = ['EU', 'NA', 'SA', 'AF', 'AS', 'OC'];
const POSITIONS = ['GK', 'DF', 'MF', 'FW'];
const regionArb = fc.constantFrom(...REGIONS);
const positionArb = fc.constantFrom(...POSITIONS);

const playerArb = fc
  .record({
    player_id: fc.uuid(),
    region: regionArb,
    position: positionArb,
    progress_level: fc.integer({ min: 0, max: 3 }),
    created_at: fc.option(fc.integer({ min: 0, max: 5 })),
  })
  .map((p) => ({ wallet: `W-${p.player_id}`, metadata_uri: null, is_active: 1, ...p }))
  .map((p) => p as unknown as PlayerRow);

const playersArb = fc.uniqueArray(playerArb, { maxLength: 40, selector: (p) => p.player_id });

const prefsArb: fc.Arbitrary<ScoutPreferences> = fc.record({
  region: fc.option(regionArb),
  position: fc.option(positionArb),
  minTier: fc.integer({ min: 0, max: 3 }),
  contactedIds: fc.constant(new Set<string>()),
  hasHistory: fc.boolean(),
});

const scoredArb = fc
  .array(fc.integer({ min: 0, max: MAX_SCORE }), { minLength: 40, maxLength: 40 })
  .chain((scores) =>
    playersArb.map((players) =>
      players.map((p, i) => ({ ...p, _score: scores[i] }) as ScoredPlayer),
    ),
  );

describe('scorePlayer', () => {
  it('stays between 0 and MAX_SCORE', () => {
    fc.assert(
      fc.property(playerArb, prefsArb, fc.boolean(), fc.boolean(), (p, prefs, seen, recent) => {
        const score = scorePlayer(
          p,
          { ...prefs, contactedIds: new Set(seen ? [p.player_id] : []) },
          new Set(recent ? [p.player_id] : []),
        );
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(MAX_SCORE);
      }),
    );
  });

  it('never drops when a player gains a signal', () => {
    fc.assert(
      fc.property(playerArb, prefsArb, (p, prefs) => {
        const base = scorePlayer(p, prefs, new Set());
        const improved = [
          scorePlayer(p, prefs, new Set([p.player_id])),
          scorePlayer({ ...p, progress_level: p.progress_level + 1 }, prefs, new Set()),
          scorePlayer({ ...p, region: prefs.region ?? p.region }, prefs, new Set()),
          scorePlayer({ ...p, position: prefs.position ?? p.position }, prefs, new Set()),
        ];
        for (const score of improved) expect(score).toBeGreaterThanOrEqual(base);
      }),
    );
  });
});

describe('derivePreferences', () => {
  const signalArb = fc.record({ region: regionArb, position: positionArb });
  const toSearches = (signals: Array<{ region: string; position: string }>) =>
    signals.map((s) => ({ filters: JSON.stringify(s) }) as SavedSearchRow);
  const toBookmarks = (signals: Array<{ region: string; position: string }>) =>
    signals.map((s, i) => ({ player_id: `b${i}`, ...s }));

  it('picks a region and position with the highest weight', () => {
    fc.assert(
      fc.property(
        fc.array(signalArb, { minLength: 1, maxLength: 20 }),
        fc.array(signalArb, { maxLength: 20 }),
        (searches, bookmarks) => {
          const prefs = derivePreferences(toSearches(searches), toBookmarks(bookmarks), new Set());
          for (const key of ['region', 'position'] as const) {
            const weights = new Map<string, number>();
            for (const s of searches) weights.set(s[key], (weights.get(s[key]) ?? 0) + 2);
            for (const b of bookmarks) weights.set(b[key], (weights.get(b[key]) ?? 0) + 1);
            expect(weights.get(prefs[key]!)).toBe(Math.max(...weights.values()));
          }
        },
      ),
    );
  });

  it('does not depend on the order of the signals', () => {
    fc.assert(
      fc.property(fc.array(signalArb, { maxLength: 20 }), (signals) => {
        const forward = derivePreferences(toSearches(signals), toBookmarks(signals), new Set());
        const reversed = [...signals].reverse();
        const backward = derivePreferences(toSearches(reversed), toBookmarks(reversed), new Set());
        expect(backward).toEqual(forward);
      }),
    );
  });
});

describe('compareScoredPlayers', () => {
  it('orders any permutation of the same players identically', () => {
    fc.assert(
      fc.property(scoredArb, (players) => {
        const forward = [...players].sort(compareScoredPlayers).map((p) => p.player_id);
        const backward = [...players]
          .reverse()
          .sort(compareScoredPlayers)
          .map((p) => p.player_id);
        expect(backward).toEqual(forward);
      }),
    );
  });

  it('puts higher scores first', () => {
    fc.assert(
      fc.property(scoredArb, (players) => {
        const scores = [...players].sort(compareScoredPlayers).map((p) => p._score);
        expect(scores).toEqual([...scores].sort((a, b) => b - a));
      }),
    );
  });
});

describe('applyPagination', () => {
  it('returns every player exactly once across pages', () => {
    fc.assert(
      fc.property(playersArb, fc.integer({ min: 1, max: 100 }), (players, pageSize) => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const { page, nextCursor } = applyPagination(players, cursor, pageSize);
          expect(page.length).toBeLessThanOrEqual(pageSize);
          seen.push(...page.map((p) => p.player_id));
          cursor = nextCursor ?? undefined;
        } while (cursor && seen.length <= players.length);
        expect(seen).toEqual(players.map((p) => p.player_id));
      }),
    );
  });
});

describe('buildRecommendations', () => {
  it('never recommends a player the scout has already contacted', async () => {
    await fc.assert(
      fc.asyncProperty(playersArb, fc.array(fc.boolean()), async (players, flags) => {
        const contacted = players.filter((_, i) => flags[i]).map((p) => p.player_id);
        (db.getSavedSearchesByScout as jest.Mock).mockResolvedValue([
          { filters: JSON.stringify({ region: 'EU' }) },
        ]);
        (db.getBookmarkedPlayerAttributes as jest.Mock).mockResolvedValue([]);
        (db.getContactUnlocksByScout as jest.Mock).mockResolvedValue(
          contacted.map((player_id) => ({ player_id })),
        );
        (db.queryPlayers as jest.Mock).mockResolvedValue(players);

        const { ranked } = await buildRecommendations('GSCOUT');
        expect(ranked.map((p) => p.player_id).sort()).toEqual(
          players
            .map((p) => p.player_id)
            .filter((id) => !contacted.includes(id))
            .sort(),
        );
      }),
    );
  });
});
