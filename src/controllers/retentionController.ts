import { Request, Response, NextFunction } from 'express';
import { runRetention, getEventRetentionImpact } from '../services/retention';

export async function getRetentionDryRun(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await runRetention(true);
    const impact = await getEventRetentionImpact();
    res.json({
      success: true,
      dryRun: true,
      data: result,
      eventRetentionImpact: {
        authoritative: {
          count: impact.authoritativeEligible,
          action: impact.allowEventDelete ? 'delete' : 'archive',
          note: 'Authoritative events are archived with a signed checkpoint and never deleted by default.',
        },
        nonAuthoritative: {
          count: impact.nonAuthoritativeEligible,
          action: 'delete',
          note: 'Only non-authoritative event types may be deleted.',
        },
      },
    });
  } catch (err) {
    next(err);
  }
}
