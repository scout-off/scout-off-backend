import { queryTopPlayersByTier } from '../src/db/repositories/players';
import { dbRun } from './helpers/db';

/** New scouts have no history, so they are shown the highest-tier active players. */
describe('scout recommendations fallback for new scouts', () => {
  beforeEach(async () => {
    await dbRun('DELETE FROM players');
    const insert = (id: string, tier: number, createdAt: number, isActive: number) =>
      dbRun(
        `INSERT INTO players (player_id, wallet, progress_level, created_at, registered_at, is_active)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, `G-${id}`, tier, createdAt, createdAt, isActive],
      );
    // The oldest players come first and have the lowest tiers.
    for (let i = 0; i < 30; i++) await insert(`p${i}`, i % 10, 1000 + i, 1);
    for (let i = 0; i < 3; i++) await insert(`x${i}`, 99, 5000 + i, 0);
  });

  it('orders by tier, then recency', async () => {
    const players = await queryTopPlayersByTier(4);
    expect(players.map((p) => p.player_id)).toEqual(['p29', 'p19', 'p9', 'p28']);
  });

  it('pages through every active player once and never returns deactivated ones', async () => {
    const pages = [];
    for (const offset of [0, 10, 20, 30]) pages.push(await queryTopPlayersByTier(10, offset));
    expect(pages.map((page) => page.length)).toEqual([10, 10, 10, 0]);
    const ids = pages.flat().map((p) => p.player_id);
    expect(new Set(ids).size).toBe(30);
    expect(ids.some((id) => id.startsWith('x'))).toBe(false);
  });
});
