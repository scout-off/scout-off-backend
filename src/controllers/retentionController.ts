import { Request, Response, NextFunction } from 'express';
import { runRetention } from '../services/retention';

export async function getRetentionDryRun(
  _req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const result = await runRetention(true);
    res.json({
      success: true,
      dryRun: true,
      data: result,
      eventRetentionImpact: {
        authoritative: {
          count: result?.eventRetention?.authoritativeCount ?? 0,
          action: 'archive',
          note: 'Authoritative events are archived with a signed checkpoint and never deleted by default.',
        },
        nonAuthoritative: {
          count: result?.eventRetention?.nonAuthoritativeCount ?? 0,
          action: 'delete',
          note: 'Only non-authoritative event types may be deleted.',
        },
        roleMemberships: {
          preserved: true,
          note: 'contract_role_memberships is materialized into a persisted table maintained by the indexer, so role memberships survive event retention.',
        },
      },
    });
  } catch (err) {
    next(err);
  }
}