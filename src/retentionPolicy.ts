import type { UnixMillis, UnixSeconds } from './utils/time';

export type RetentionStrategy = 'delete' | 'aggregate-then-delete' | 'archive-with-checkpoint';

/**
 * The unit a retention clock column is stored in.
 * - 's'   – Unix seconds (branded `UnixSeconds` in repositories)
 * - 'ms'  – Unix milliseconds (branded `UnixMillis` in repositories)
 * - 'iso' – ISO-8601 string
 */
export type RetentionClock = 's' | 'ms' | 'iso';

/** Maps a declared clock to the TypeScript type repositories must store in that column. */
export interface RetentionClockTypes {
  s: UnixSeconds;
  ms: UnixMillis;
  iso: string;
}

export type RetentionClockValue<C extends RetentionClock> = RetentionClockTypes[C];

export const retentionTargets = {
  profile_views: { column: 'viewed_at', strategy: 'aggregate-then-delete', clock: 's', key: 'id' },
  webhook_deliveries: { column: 'created_at', strategy: 'delete', clock: 'ms', key: 'id' },
  webhook_delivery_attempts: { column: 'created_at', strategy: 'delete', clock: 'ms', key: 'id' },
  security_event_log: { column: 'created_at', strategy: 'delete', clock: 'ms', key: 'id' },
  webhook_dead_letters: { column: 'created_at', strategy: 'delete', clock: 'iso', key: 'id' },
  idempotency_keys: { column: 'expires_at', strategy: 'delete', clock: 'ms', key: 'key' },
  events: { column: 'created_at', strategy: 'archive-with-checkpoint', clock: 'ms', key: 'id' },
  audit_log: { column: 'created_at', strategy: 'archive-with-checkpoint', clock: 'iso', key: 'id' },
  data_export_jobs: { column: 'expires_at', strategy: 'delete', clock: 'ms', key: 'id' },
} as const satisfies Record<
  string,
  { column: string; strategy: RetentionStrategy; clock: RetentionClock; key: string }
>;

export type RetentionTable = keyof typeof retentionTargets;

/**
 * Returns the declared clock unit for a retention target. Used by the
 * clock-consistency test to assert that the value a repository actually
 * stores matches the unit declared here.
 */
export function getRetentionClock(table: RetentionTable): RetentionClock {
  return retentionTargets[table].clock;
}

/**
 * Classifies an observed stored timestamp value into the clock unit it
 * represents, so tests can compare it against `getRetentionClock`.
 */
export function detectClockUnit(value: unknown): RetentionClock {
  if (typeof value === 'string') {
    if (Number.isNaN(Date.parse(value))) {
      throw new Error(`Unrecognised timestamp string: ${value}`);
    }
    return 'iso';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Values below this threshold (year ~2001 in ms, year ~5138 in s) are
    // treated as seconds; anything larger is milliseconds.
    return Math.abs(value) < 1e11 ? 's' : 'ms';
  }
  throw new Error(`Unrecognised timestamp value: ${String(value)}`);
}
export interface RetentionPolicy {
  table: keyof typeof retentionTargets;
  column: string;
  days: number;
  strategy: RetentionStrategy;
}
export const defaultRetentionPolicies: RetentionPolicy[] = [
  { table: 'profile_views', column: 'viewed_at', days: 180, strategy: 'aggregate-then-delete' },
  { table: 'webhook_deliveries', column: 'created_at', days: 30, strategy: 'delete' },
  { table: 'webhook_delivery_attempts', column: 'created_at', days: 30, strategy: 'delete' },
  { table: 'security_event_log', column: 'created_at', days: 90, strategy: 'delete' },
  { table: 'webhook_dead_letters', column: 'created_at', days: 90, strategy: 'delete' },
  { table: 'idempotency_keys', column: 'expires_at', days: 0, strategy: 'delete' },
  { table: 'data_export_jobs', column: 'expires_at', days: 0, strategy: 'delete' },
  { table: 'events', column: 'created_at', days: 365, strategy: 'archive-with-checkpoint' },
  { table: 'audit_log', column: 'created_at', days: 365, strategy: 'archive-with-checkpoint' },
];

/**
 * Event types that are the source of truth for derived state (role memberships,
 * milestones, subscriptions, ...). They must never be deleted without first
 * being archived with a verifiable checkpoint.
 */
export const authoritativeEventTypes: readonly string[] = [
  'player_registered',
  'milestone_created',
  'milestone_updated',
  'milestone_completed',
  'role_granted',
  'role_revoked',
  'scout_subscribed',
  'scout_unsubscribed',
] as const;

/** Event types that are purely informational and safe to delete outright. */
export const nonAuthoritativeEventTypes: readonly string[] = [
  'profile_viewed',
  'search_performed',
  'page_viewed',
] as const;

const authoritativePrefixes = ['milestone_', 'role_'] as const;

/** Returns true when the given event type is authoritative (or unknown). */
export function isAuthoritativeEventType(eventType: string): boolean {
  if (authoritativeEventTypes.includes(eventType)) return true;
  if (authoritativePrefixes.some((prefix) => eventType.startsWith(prefix))) return true;
  // Unknown types are treated as authoritative so nothing is deleted by accident.
  return !nonAuthoritativeEventTypes.includes(eventType);
}

/**
 * Validates that a policy set does not delete authoritative event types unless
 * the operator explicitly opted in via RETENTION_ALLOW_EVENT_DELETE=true.
 */
export function validateEventRetentionSafety(
  policies: RetentionPolicy[],
  allowEventDelete: boolean,
): void {
  const eventsPolicy = policies.find((p) => p.table === 'events');
  if (!eventsPolicy || eventsPolicy.strategy !== 'delete') return;
  if (allowEventDelete) return;
  throw new Error(
    'Unsafe retention policy: deleting from "events" removes authoritative event types ' +
      `(${authoritativeEventTypes.join(', ')}, milestone_*, role_*, ...) that derived state depends on. ` +
      'Use strategy "archive-with-checkpoint" or set RETENTION_ALLOW_EVENT_DELETE=true to override.',
  );
}

/** Identifiers and strategies are allowlisted; configuration never supplies SQL. */
export function parseRetentionPolicies(
  raw?: string,
  options: { allowEventDelete?: boolean } = {},
): RetentionPolicy[] {
  const input: unknown =
    raw === undefined || raw.trim() === '' ? defaultRetentionPolicies : JSON.parse(raw);
  if (!Array.isArray(input)) throw new Error('RETENTION_POLICIES must be a JSON array');
  const seen = new Set<string>();
  const policies = input.map((item: unknown) => {
    if (!item || typeof item !== 'object') throw new Error('Invalid retention policy');
    const p = item as RetentionPolicy;
    if (!Object.prototype.hasOwnProperty.call(retentionTargets, p.table))
      throw new Error(`Unsupported retention table: ${p.table}`);
    const target = retentionTargets[p.table];
    if (
      p.column !== target.column ||
      p.strategy !== target.strategy ||
      !Number.isSafeInteger(p.days) ||
      p.days < 0 ||
      p.days > 36500
    ) {
      throw new Error(`Invalid retention column, strategy or days for ${p.table}`);
    }
    if ((p.table === 'profile_views' || p.table === 'audit_log') && p.days < 1)
      throw new Error(`${p.table} retention must be at least one day`);
    if (seen.has(p.table)) throw new Error(`Duplicate retention table: ${p.table}`);
    seen.add(p.table);
    return { table: p.table, column: p.column, days: p.days, strategy: p.strategy };
  });
  validateEventRetentionSafety(policies, options.allowEventDelete === true);
  return policies;
}
