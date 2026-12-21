import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth';
import { validateBody, validateQuery } from '../middleware/validate';
import { methodNotAllowed } from '../middleware/methodNotAllowed';
import {
  blockUser,
  unblockUser,
  getBlockStatus,
  listBlocks,
  reportUser,
  listReports,
  resolveReport,
} from '../services/chat';
import { ok, fail } from '../utils/response';

const router = Router();

const blockUserSchema = z.object({
  targetWallet: z.string().min(1, 'targetWallet is required'),
});

const fileReportSchema = z.object({
  reportedWallet: z.string().min(1, 'reportedWallet is required'),
  threadId: z.string().min(1, 'threadId is required'),
  reason: z.string().min(1, 'reason is required').max(500, 'reason must not exceed 500 characters'),
});

const updateReportSchema = z.object({
  status: z.enum(['pending', 'reviewed', 'resolved', 'dismissed'], {
    errorMap: () => ({ message: 'status must be one of: pending, reviewed, resolved, dismissed' }),
  }),
});

const blockStatusQuerySchema = z.object({
  target: z.string().min(1, 'target wallet is required'),
});

const listReportsQuerySchema = z.object({
  status: z.string().optional(),
});

/**
 * GET  /api/moderation/blocks         - list caller's active blocks
 * POST /api/moderation/blocks         - block a user { targetWallet }
 */
router.route('/blocks')
  .get(
    requireAuth,
    (req: Request, res: Response): void => {
      try {
        const blocks = listBlocks(req.account!);
        res.json(ok(blocks));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .post(
    requireAuth,
    validateBody(blockUserSchema),
    (req: Request, res: Response): void => {
      try {
        const { targetWallet } = req.body as z.infer<typeof blockUserSchema>;
        const block = blockUser(req.account!, targetWallet);
        res.status(201).json(ok(block));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * GET /api/moderation/blocks/status?target=<wallet>
 *
 * Check whether the caller has blocked or is blocked by a given wallet.
 */
router.route('/blocks/status')
  .get(
    requireAuth,
    validateQuery(blockStatusQuerySchema),
    (req: Request, res: Response): void => {
      try {
        const { target } = req.query as unknown as z.infer<typeof blockStatusQuerySchema>;
        const status = getBlockStatus(req.account!, target);
        res.json(ok(status));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * DELETE /api/moderation/blocks/:id  - remove a block (must be the blocker)
 */
router.route('/blocks/:id')
  .delete(
    requireAuth,
    (req: Request, res: Response): void => {
      try {
        unblockUser(req.params.id, req.account!);
        res.status(204).send();
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['DELETE']));

/**
 * GET  /api/moderation/reports        - admin: list all reports
 * POST /api/moderation/reports        - file a report
 */
router.route('/reports')
  .get(
    requireRole('admin'),
    validateQuery(listReportsQuerySchema),
    (req: Request, res: Response): void => {
      try {
        const { status } = req.query as unknown as z.infer<typeof listReportsQuerySchema>;
        const reports = listReports(status);
        res.json(ok(reports));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .post(
    requireAuth,
    validateBody(fileReportSchema),
    (req: Request, res: Response): void => {
      try {
        const { reportedWallet, threadId, reason } = req.body as z.infer<typeof fileReportSchema>;
        const report = reportUser(req.account!, reportedWallet, threadId, reason);
        res.status(201).json(ok(report));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * PATCH /api/moderation/reports/:id   - admin: update report status
 */
router.route('/reports/:id')
  .patch(
    requireRole('admin'),
    validateBody(updateReportSchema),
    (req: Request, res: Response): void => {
      try {
        const { status } = req.body as z.infer<typeof updateReportSchema>;
        resolveReport(req.params.id, status);
        res.status(204).send();
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['PATCH']));

export default router;
