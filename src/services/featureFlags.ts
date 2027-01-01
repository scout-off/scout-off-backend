import { createHash } from 'crypto';
import { getFeatureFlag, getAllFeatureFlags, upsertFeatureFlag } from '../db';
import { logAuditEvent } from './audit';

/** Named feature flags. Add new constants here as features are gated. */
export const FeatureFlags = {
  SAVED_SEARCHES: 'saved_searches',
  /** Fractionalized player-sponsorship via Player Tokens (scaffold stage). */
  PLAYER_TOKENS_ENABLED: 'player_tokens_enabled',
  SAVED_SEARCH_ALERTS_ENABLED: 'saved_search_alerts_enabled',
  GRAPHQL_ENABLED: 'graphql_enabled',
} as const;

/** Controls whether the /graphql endpoint is served. Off by default (#1126). */
export const GRAPHQL_ENABLED = FeatureFlags.GRAPHQL_ENABLED;

/** Controls whether saved-search match alerts are evaluated and delivered (#2006). */
export const SAVED_SEARCH_ALERTS_ENABLED = FeatureFlags.SAVED_SEARCH_ALERTS_ENABLED;

export type FeatureFlagName = (typeof FeatureFlags)[keyof typeof FeatureFlags];

export interface FeatureFlagContext {
  /** Authenticated account (e.g. scout wallet). Used for targeting rules. */
  account?: string;
  /** Roles assigned to the caller (e.g. ['admin']). */
  roles?: string[];
}

/** Ordered targeting rule. First matching rule wins; otherwise the flag's
 *  default `enabled` value is used. */
export type FeatureFlagRule =
  { allowWallets: string[] } | { roles: string[] } | { percentage: number };

export interface CompiledFeatureFlag {
  enabled: boolean;
  rules: FeatureFlagRule[];
}

const cache = new Map<string, CompiledFeatureFlag>();

/** Clear the in-memory cache (used in tests). */
export function clearFeatureFlagCache(): void {
  cache.clear();
}

/** No-op bootstrap kept for backwards compatibility — the feature_flags table
 *  is created and seeded by the SQL migrations (db/010_feature_flags.sql). */
export function bootstrapFeatureFlags(): void {
  /* table + seed rows are owned by the migrations */
}

/** Deterministic percentage bucketing: sha256(flagName + ':' + account) mod 10000
 *  < percentage * 100. Anonymous callers never match a percentage rule. */
export function isInPercentageRollout(
  flagName: string,
  account: string | undefined,
  percentage: number,
): boolean {
  if (!account) return false;
  if (percentage <= 0) return false;
  if (percentage >= 100) return true;
  const hash = createHash('sha256').update(`${flagName}:${account}`).digest('hex');
  const bucket = parseInt(hash.slice(0, 8), 16) % 10000;
  return bucket < percentage * 100;
}

function parseRules(raw: unknown): FeatureFlagRule[] {
  if (!raw) return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (r): r is FeatureFlagRule => typeof r === 'object' && r !== null && !Array.isArray(r),
  );
}

function compileRow(row: { enabled?: number; rules?: unknown } | undefined): CompiledFeatureFlag {
  return {
    enabled: row?.enabled === 1,
    rules: parseRules(row?.rules),
  };
}

async function getCompiled(flagName: string): Promise<CompiledFeatureFlag> {
  const cached = cache.get(flagName);
  if (cached) return cached;
  const row = await getFeatureFlag(flagName);
  const compiled = compileRow(row as { enabled?: number; rules?: unknown } | undefined);
  cache.set(flagName, compiled);
  return compiled;
}

/** Evaluate compiled rules against a context. First matching rule wins. */
export function evaluateRules(
  flagName: string,
  compiled: CompiledFeatureFlag,
  context?: FeatureFlagContext,
): boolean {
  const account = context?.account;
  const roles = context?.roles ?? [];
  for (const rule of compiled.rules) {
    if ('allowWallets' in rule && Array.isArray(rule.allowWallets)) {
      if (account && rule.allowWallets.includes(account)) return true;
    } else if ('roles' in rule && Array.isArray(rule.roles)) {
      if (roles.some((r) => rule.roles.includes(r))) return true;
    } else if ('percentage' in rule && typeof rule.percentage === 'number') {
      if (isInPercentageRollout(flagName, account, rule.percentage)) return true;
    }
  }
  return compiled.enabled;
}

/**
 * Returns whether a named feature flag is enabled for the given context.
 * Reads from an in-process cache that is refreshed on admin updates.
 */
export async function isFeatureEnabled(
  flagName: string,
  context?: FeatureFlagContext,
): Promise<boolean> {
  const compiled = await getCompiled(flagName);
  if (compiled.rules.length === 0) {
    return compiled.enabled;
  }
  return evaluateRules(flagName, compiled, context);
}

/** Convenience check for the saved-search alerts pipeline (#2006). */
export async function isSavedSearchAlertsEnabled(): Promise<boolean> {
  return isFeatureEnabled(FeatureFlags.SAVED_SEARCH_ALERTS_ENABLED);
}

/** Update a flag at runtime and refresh the in-process cache immediately.
 *  Reads the old value first so it can be written to the audit trail.
 */
export async function setFeatureFlag(
  flagName: string,
  enabled: boolean,
  updatedBy: string,
  rules?: FeatureFlagRule[],
): Promise<void> {
  const oldRow = await getFeatureFlag(flagName);
  const oldValue = oldRow ? oldRow.enabled === 1 : false;
  const oldRules = parseRules((oldRow as { rules?: unknown } | undefined)?.rules);

  await upsertFeatureFlag({
    name: flagName,
    enabled: enabled ? 1 : 0,
    rules: rules ? JSON.stringify(rules) : undefined,
    updated_at: Date.now(),
    updated_by: updatedBy,
  });
  const newRules = rules ?? oldRules;
  cache.set(flagName, { enabled, rules: newRules });

  await logAuditEvent({
    action: 'feature_flag_toggled',
    timestamp: new Date().toISOString(),
    adminWallet: updatedBy,
    queryParams: {
      flag_name: flagName,
      old_value: oldValue,
      new_value: enabled,
      old_rules: oldRules,
      new_rules: newRules,
      admin_wallet: updatedBy,
    },
  }).catch(() => {});
}

/** Return all feature flag rows from the DB (bypasses in-process cache). */
export { getAllFeatureFlags };
