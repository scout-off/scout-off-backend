import { insertAuditLog } from '../src/db/repositories/audit';
import { insertWebhookDeadLetter } from '../src/db/repositories/webhookDeadLetters';
import { insertWebhookDelivery } from '../src/db/repositories/webhookDeliveries';
import { recordProfileView } from '../src/db/repositories/profileViews';
import { nowSeconds } from '../src/utils/time';
import config from '../src/config';
import { runRetention } from '../src/services/retention';
import { dbGet, dbRun, isPostgres } from './helpers/db';
import {
  defaultRetentionPolicies,
  detectClockUnit,
  getRetentionClock,
  retentionTargets,
  type RetentionTable,
} from '../src/retentionPolicy';

/**
 * Retention compares a cutoff with each table's clock column. If the declared
 * unit is wrong, a sweep deletes everything or nothing, so check it against the
 * values the real repositories store.
 */
const WRITERS: Partial<Record<RetentionTable, () => unknown>> = {
  profile_views: () => {
    const now = nowSeconds();
    return recordProfileView({
      scout_wallet: 'GCLOCKVIEWER',
      player_id: 'clock-player',
      viewed_at: now,
      created_at: now,
    });
  },
  webhook_deliveries: () =>
    insertWebhookDelivery({
      subscriptionId: '1',
      eventType: 'player_registered',
      deliveryId: 'clock-delivery',
      attemptCount: 1,
      status: 'success',
    }),
  webhook_dead_letters: () =>
    insertWebhookDeadLetter({
      subscriptionId: null,
      url: 'https://example.com',
      eventType: 'player_registered',
      payload: '{}',
      deliveryId: 'clock-dead-letter',
      failureReason: 'test',
      attempts: 1,
    }),
  audit_log: () => insertAuditLog({ action: 'clock_test', createdAt: new Date().toISOString() }),
};

/** These repositories still use the synchronous SQLite handle (#640). */
const SQLITE_ONLY: RetentionTable[] = ['webhook_deliveries', 'webhook_dead_letters'];
const TABLES = (Object.keys(WRITERS) as RetentionTable[]).filter(
  (table) => !isPostgres() || !SQLITE_ONLY.includes(table),
);
const DAY_MS = 86_400_000;

describe('retention clock consistency', () => {
  const originalPolicies = config.retention.policies;
  afterEach(() => {
    config.retention.policies = originalPolicies;
  });

  it.each(TABLES)(
    'keeps a fresh %s row and selects it once its retention period has passed',
    async (table) => {
      const policy = defaultRetentionPolicies.find((p) => p.table === table)!;
      config.retention.policies = [policy];
      await dbRun(`DELETE FROM ${table}`);
      await WRITERS[table]!();

      const now = Date.now();
      expect(await runRetention(true, now)).toMatchObject([{ table, eligible: 0 }]);
      const expired = now + (policy.days + 2) * DAY_MS;
      expect(await runRetention(true, expired)).toMatchObject([{ table, eligible: 1 }]);
    },
  );

  it.each(TABLES)('stores %s timestamps in the declared unit', async (table) => {
    await dbRun(`DELETE FROM ${table}`);
    await WRITERS[table]!();
    const { column } = retentionTargets[table];
    const row = await dbGet<{ ts: unknown }>(`SELECT ${column} AS ts FROM ${table}`);
    expect(detectClockUnit(row!.ts)).toBe(getRetentionClock(table));
  });
});
