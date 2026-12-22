import request from 'supertest';
import { app } from '../src/app';
import { db } from '../src/db';
import { recordProfileView } from '../src/repositories/profileViewRepository';
import { runRetention } from '../src/services/retention';
import { retentionTargets } from '../src/retentionPolicy';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_S = 24 * 60 * 60;

/**
 * Helper to compute a timestamp in the clock declared by the retention policy
 * for a given target. This mirrors how the retention service interprets the
 * `clock` field so the test can build rows in the same unit the writer uses.
 */
function timestampForClock(clock: 'ms' | 's', ageDays: number): number {
  const now = Date.now();
  if (clock === 's') {
    return Math.floor(now / 1000) - ageDays * DAY_S;
  }
  return now - ageDays * DAY_MS;
}

describe('retention clock guards', () => {
  beforeAll(async () => {
    await db.migrate.latest();
  });

  afterAll(async () => {
    await db.destroy();
  });

  beforeEach(async () => {
    await db('profile_views').truncate();
    await db('webhook_deliveries').truncate();
    await db('security_event_log').truncate();
    await db('webhook_dead_letters').truncate();
    await db('idempotency_keys').truncate();
    await db('events').truncate();
    await db('audit_log').truncate();
    await db('data_export_jobs').truncate();
  });

  describe('profile_views', () => {
    it('does not select fresh profile views but selects 200-day-old rows', async () => {
      // Write a fresh profile view using the real repository function.
      const freshPlayerId = 'player-fresh';
      await recordProfileView(freshPlayerId, 'viewer-fresh');

      // Insert a 200-day-old row using the same clock the writer uses (seconds).
      const oldPlayerId = 'player-old';
      const oldViewedAt = Math.floor(Date.now() / 1000) - 200 * DAY_S;
      await db('profile_views').insert({
        player_id: oldPlayerId,
        viewer_id: 'viewer-old',
        viewed_at: oldViewedAt,
      });

      const result = await runRetention(true);

      const profileViewsResult = result.targets.find(
        (t) => t.table === 'profile_views'
      );
      expect(profileViewsResult).toBeDefined();

      // The fresh row must not be selected for deletion.
      const selectedIds: string[] = profileViewsResult!.selectedIds ?? [];
      expect(selectedIds).not.toContain(freshPlayerId);

      // The old row must be selected for deletion.
      expect(selectedIds).toContain(oldPlayerId);
    });

    it('reports correct eligible counts via GET /api/admin/retention/dry-run', async () => {
      await recordProfileView('player-fresh-http', 'viewer-fresh-http');

      const oldViewedAt = Math.floor(Date.now() / 1000) - 200 * DAY_S;
      await db('profile_views').insert({
        player_id: 'player-old-http',
        viewer_id: 'viewer-old-http',
        viewed_at: oldViewedAt,
      });

      const res = await request(app)
        .get('/api/admin/retention/dry-run')
        .set('x-admin-token', process.env.ADMIN_TOKEN ?? 'test-admin-token');

      expect(res.status).toBe(200);

      const profileViews = res.body.targets.find(
        (t: { table: string }) => t.table === 'profile_views'
      );
      expect(profileViews).toBeDefined();
      expect(profileViews.eligibleCount).toBe(1);
    });
  });

  describe('other retention targets', () => {
    const targets = retentionTargets.filter(
      (t) => t.table !== 'profile_views'
    );

    it.each(targets.map((t) => [t.table, t] as const))(
      '%s: fresh row is not selected, expired row is selected',
      async (table, target) => {
        const clock = target.clock;
        const retentionDays = target.retentionDays;

        const freshTs = timestampForClock(clock, 0);
        const expiredTs = timestampForClock(clock, retentionDays + 30);

        // Insert a fresh row and an expired row using the target's column.
        await db(table).insert({
          [target.column]: freshTs,
          ...(target.extraColumns ?? {}),
        });
        await db(table).insert({
          [target.column]: expiredTs,
          ...(target.extraColumns ?? {}),
        });

        const result = await runRetention(true);
        const targetResult = result.targets.find((t) => t.table === table);
        expect(targetResult).toBeDefined();

        // The fresh row must not be selected.
        const selectedIds: unknown[] = targetResult!.selectedIds ?? [];
        expect(selectedIds).not.toContain(freshTs);

        // The expired row must be selected.
        expect(selectedIds).toContain(expiredTs);
      }
    );
  });
});