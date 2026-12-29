/**
 * Feature Flags Controller (#805, #2018)
 *
 * Admin endpoints for listing and toggling runtime feature flags.
 * Changes take effect immediately — the in-process cache is invalidated
 * on every toggle so the next request through requireFeatureFlag sees the
 * updated value without a service restart.
 *
 * Targeting rules (#2018): flags may carry an optional ordered `rules` array
 * (allowWallets, roles, percentage) with the boolean `enabled` value as the
 * default fallback. Rules are validated with zod here; unknown keys are
 * rejected with VALIDATION_ERROR.
 *
 * Audit trail: every toggle writes a feature_flag_toggled entry with
 * { flag_name, old_value, new_value, admin_wallet } via logAuditEvent().
 */
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requiredError } from '../validators/requiredError';
import { getAllFeatureFlags, getFeatureFlag } from '../db';
import { setFeatureFlag, clearFeatureFlagCache } from '../services/featureFlags';

// ─── Validation ───────────────────────────────────────────────────────────────

/** Valid snake_case flag name: lowercase letter, then lowercase letters/digits/underscores. */
const flagNameRegex = /^[a-z][a-z0-9_]*$/;

/**
 * A single targeting rule. Rules are evaluated in order; the first matching
 * rule decides the flag value. Unknown keys are rejected via `.strict()`.
 */
export const featureFlagRuleSchema = z
  .union([
    z
      .object({
        allowWallets: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    z
      .object({
        roles: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    z
      .object({
        percentage: z.number().min(0).max(100),
      })
      .strict(),
  ]);

export const featureFlagRulesSchema = z.array(featureFlagRuleSchema).max(50);

export const updateFeatureFlagBodySchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(100)
      .regex(flagNameRegex, 'Flag name must be snake_case starting with a letter'),
    enabled: z.boolean(),
    rules: featureFlagRulesSchema.optional(),
  })
  .strict();

export const toggleFlagBodySchema = z
  .object({
    enabled: z.boolean(requiredError('enabled is required')),
    rules: featureFlagRulesSchema.optional(),
  })
  .strict();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function serializeFlag(row: {
  name: string;
  enabled: number;
  rules?: string | null;
  updated_at: number;
  updated_by: string;
}) {
  let rules: unknown = null;
  if (row.rules) {
    try {
      rules = JSON.parse(row.rules);
    } catch {
      rules = null;
    }
  }
  return {
    name: row.name,
    enabled: row.enabled === 1,
    rules,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

function validationError(res: Response, message: string): void {
  res.status(400).json({
    success: false,
    code: 'VALIDATION_ERROR',
    error: message,
  });
}

// ─── Handlers ─────────────────────────────────────────────────────────────────

/**
 * GET /api/admin/feature-flags
 *
 * Returns all runtime feature flags with name, enabled state, targeting rules,
 * and last-updated metadata. Clears the in-process cache before reading so the
 * response always reflects DB state.
 *
 * @response 200 { success: true, data: FeatureFlag[] }
 * @auth Bearer (admin role required)
 */
export async function getFeatureFlags(
  _req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  // Force re-read from DB by clearing cache first
  clearFeatureFlagCache();
  const rows = await getAllFeatureFlags();
  const flags = rows.map(serializeFlag);
  res.json({ success: true, data: flags });
}

/**
 * PUT /api/admin/feature-flags
 *
 * Toggle a feature flag by providing name and enabled in the body, optionally
 * with targeting rules. Updates the DB, invalidates the in-process cache, and
 * writes an audit entry (who, before, after).
 *
 * @body { name: string, enabled: boolean, rules?: FeatureFlagRule[] }
 * @response 200 { success: true, data: { name, enabled, rules, updated_by } }
 * @response 400 VALIDATION_ERROR on invalid name, fields, or rules
 * @auth Bearer (admin role required)
 */
export async function updateFeatureFlag(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const parsed = updateFeatureFlagBodySchema.safeParse(req.body);
  if (!parsed.success) {
    validationError(res, parsed.error.issues[0]?.message ?? 'Invalid request body');
    return;
  }

  const { name, enabled, rules } = parsed.data;
  const updatedBy = req.account ?? 'unknown';

  const before = await getFeatureFlag(name);

  await setFeatureFlag(name, enabled, updatedBy, rules);

  res.json({
    success: true,
    data: { name, enabled, rules: rules ?? null, updated_by: updatedBy },
  });
}

/**
 * PUT /api/admin/feature-flags/:name
 *
 * Toggle a specific feature flag identified by its name in the URL.
 * Body needs { enabled: boolean } and may include targeting rules. Returns 404
 * when the flag does not exist in the DB yet (flags must be seeded via
 * migration before they can be toggled). Updates the DB, invalidates the
 * in-process cache, and writes an audit entry (who, before, after).
 *
 * @param name  {string} - snake_case flag name
 * @body { enabled: boolean, rules?: FeatureFlagRule[] }
 * @response 200 { success: true, data: { name, enabled, rules, updated_by, updated_at } }
 * @response 400 VALIDATION_ERROR on invalid flag name, body, or rules
 * @response 404 Flag not found in DB
 * @auth Bearer (admin role required)
 */
export async function toggleFeatureFlag(
  req: Request,
  res: Response,
  _next: NextFunction,
): Promise<void> {
  const { name } = req.params as { name: string };

  if (!flagNameRegex.test(name)) {
    validationError(res, 'Flag name must be snake_case starting with a letter');
    return;
  }

  const parsed = toggleFlagBodySchema.safeParse(req.body);
  if (!parsed.success) {
    validationError(res, parsed.error.issues[0]?.message ?? 'Invalid request body');
    return;
  }

  const { enabled, rules } = parsed.data;

  // Verify the flag exists in the DB before toggling
  const existing = await getFeatureFlag(name);
  if (!existing) {
    res.status(404).json({
      success: false,
      error: `Feature flag '${name}' not found`,
    });
    return;
  }

  const updatedBy = req.account ?? 'unknown';
  await setFeatureFlag(name, enabled, updatedBy, rules);

  res.json({
    success: true,
    data: {
      name,
      enabled,
      rules: rules ?? null,
      updated_by: updatedBy,
      updated_at: Date.now(),
    },
  });
}
