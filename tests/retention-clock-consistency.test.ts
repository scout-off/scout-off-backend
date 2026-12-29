import { getDb } from '../src/db';
import { insertAuditLog } from '../src/db/repositories/audit';
import { insertWebhookDeadLetter } from '../src/db/repositories/webhookDeadLetters';
import { insertWebhookDelivery } from '../src/db/repositories/webhookDeliveries';
import { recordProfileView } from '../src/db/repositories/profileViews';
import { nowSeconds } from '../src/utils/time';
import {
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

describe('retention clock consistency', () => {
  it.each(Object.keys(WRITERS) as RetentionTable[])(
    'stores %s timestamps in the declared unit',
    async (table) => {
      await WRITERS[table]!();
      const { column } = retentionTargets[table];
      const row = getDb()
        .prepare(`SELECT ${column} AS ts FROM ${table} ORDER BY rowid DESC LIMIT 1`)
        .get() as { ts: unknown };
      expect(detectClockUnit(row.ts)).toBe(getRetentionClock(table));
    },
  );
});
