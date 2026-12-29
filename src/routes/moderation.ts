import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/auth';
import { walletRateLimit } from '../middleware/rateLimit';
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
    message: 'status must be one of: pending, reviewed, resolved, dismissed',
  }),
});

const blockStatusQuerySchema = z.object({
  target: z.string().min(1, 'target wallet is required'),
});

const listReportsQuerySchema = z.object({
  status: z.string().optional(),
});

/**
 * GET /api/moderation/blocks
 *
 * List the wallets the caller has blocked.
 *
 * @response 200 { success: true, data: ChatBlock[] }
 * @auth Bearer (any authenticated wallet)
 *
 * POST /api/moderation/blocks
 *
 * Block a wallet.
 *
 * @body { targetWallet: string }
 * @response 201 { success: true, data: ChatBlock }
 * @auth Bearer (any authenticated wallet)
 */
router
  .route('/blocks')
  .get(requireAuth, walletRateLimit(), async (req: Request, res: Response): Promise<void> => {
    try {
      const blocks = await listBlocks(req.account!);
      res.json(ok(blocks));
    } catch (err: unknown) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json(fail(e.message));
    }
  })
  .post(
    requireAuth,
    walletRateLimit(),
    validateBody(blockUserSchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { targetWallet } = req.body as z.infer<typeof blockUserSchema>;
        const block = await blockUser(req.account!, targetWallet);
        res.status(201).json(ok(block));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * GET /api/moderation/blocks/status
 *
 * Check whether the caller has blocked or is blocked by a given wallet.
 *
 * @query target {string} - Wallet to check
 * @response 200 { success: true, data: BlockStatus }
 * @auth Bearer (any authenticated wallet)
 */
router
  .route('/blocks/status')
  .get(
    requireAuth,
    walletRateLimit(),
    validateQuery(blockStatusQuerySchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { target } = req.query as unknown as z.infer<typeof blockStatusQuerySchema>;
        const status = await getBlockStatus(req.account!, target);
        res.json(ok(status));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'HEAD']));

/**
 * DELETE /api/moderation/blocks/:id
 *
 * Remove a block. Only the wallet that created it may do so.
 *
 * @response 204 Block removed
 * @auth Bearer (any authenticated wallet)
 */
router
  .route('/blocks/:id')
  .delete(requireAuth, walletRateLimit(), async (req: Request, res: Response): Promise<void> => {
    try {
      await unblockUser(req.params.id as string, req.account!);
      res.status(204).send();
    } catch (err: unknown) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json(fail(e.message));
    }
  })
  .all(methodNotAllowed(['DELETE']));

/**
 * GET /api/moderation/reports
 *
 * List filed reports, optionally filtered by status.
 *
 * @query status {string} - pending, reviewed, resolved or dismissed
 * @response 200 { success: true, data: ChatReport[] }
 * @auth Bearer (admin role required)
 *
 * POST /api/moderation/reports
 *
 * Report a wallet for its behaviour in a thread.
 *
 * @body { reportedWallet: string, threadId: string, reason: string }
 * @response 201 { success: true, data: ChatReport }
 * @auth Bearer (any authenticated wallet)
 */
router
  .route('/reports')
  .get(
    requireRole('admin'),
    walletRateLimit(),
    validateQuery(listReportsQuerySchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { status } = req.query as unknown as z.infer<typeof listReportsQuerySchema>;
        const reports = await listReports(status);
        res.json(ok(reports));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .post(
    requireAuth,
    walletRateLimit(),
    validateBody(fileReportSchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { reportedWallet, threadId, reason } = req.body as z.infer<typeof fileReportSchema>;
        const report = await reportUser(req.account!, reportedWallet, threadId, reason);
        res.status(201).json(ok(report));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * PATCH /api/moderation/reports/:id
 *
 * Update the status of a report.
 *
 * @body { status: 'pending' | 'reviewed' | 'resolved' | 'dismissed' }
 * @response 204 Report updated
 * @auth Bearer (admin role required)
 */
router
  .route('/reports/:id')
  .patch(
    requireRole('admin'),
    walletRateLimit(),
    validateBody(updateReportSchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { status } = req.body as z.infer<typeof updateReportSchema>;
        await resolveReport(req.params.id as string, status);
        res.status(204).send();
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['PATCH']));

export default router;
