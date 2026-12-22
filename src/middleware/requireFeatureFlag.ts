import { Request, Response, NextFunction } from 'express';
import { isFeatureEnabled } from '../services/featureFlags';
import { ErrorCode } from '../utils/errorCodes';

/**
 * Middleware factory that blocks the request when a feature flag is disabled.
 * Changes take effect immediately via the in-process feature-flag cache.
 *
 * Passes the authenticated account (and role, when present) so targeting
 * rules such as allowWallets, roles and percentage rollouts are evaluated.
 */
export function requireFeatureFlag(flagName: string) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const account = req.account;
    const role = (req as Request & { user?: { role?: string } }).user?.role;

    const enabled = await isFeatureEnabled(flagName, {
      account,
      ...(role ? { role } : {}),
    });

    if (enabled) {
      next();
      return;
    }

    res.status(404).json({
      success: false,
      error: 'Feature not available',
      code: ErrorCode.FEATURE_DISABLED,
    });
  };
}
