import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { walletRateLimit } from '../middleware/rateLimit';
import { validateBody, validateQuery } from '../middleware/validate';
import { methodNotAllowed } from '../middleware/methodNotAllowed';
import { emptyBodySchema } from '../validators/emptyBody';
import { createOrGetThread, sendMessage, getThreadMessages, markRead } from '../services/chat';
import { ok, fail } from '../utils/response';

const router = Router();

const createThreadSchema = z.object({
  scoutWallet: z.string().min(1, 'scoutWallet is required'),
  playerId: z.string().min(1, 'playerId is required'),
});

const sendMessageSchema = z.object({
  body: z.string().min(1, 'body is required').max(2000, 'body must not exceed 2000 characters'),
});

const listMessagesQuerySchema = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

/**
 * POST /api/threads
 *
 * Create or retrieve the chat thread between a scout and player.
 * Requires a contact_unlock to exist for the (scoutWallet, playerId) pair.
 *
 * @body { scoutWallet: string, playerId: string }
 * @response 200 { success: true, data: ChatThread }
 * @response 403 { success: false, error: string } - no contact unlock
 * @auth Bearer (any authenticated role)
 */
router
  .route('/')
  .post(
    requireAuth,
    walletRateLimit(),
    validateBody(createThreadSchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { scoutWallet, playerId } = req.body as z.infer<typeof createThreadSchema>;
        const { thread, created } = await createOrGetThread(scoutWallet, playerId);
        res.status(created ? 201 : 200).json(ok(thread));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['POST']));

/**
 * GET /api/threads/:id/messages
 *
 * List messages in a thread (cursor-based, newest-first).
 *
 * @query before {number} - Return messages older than this Unix-millisecond timestamp
 * @query limit {number} - Page size (default 30, max 100)
 * @response 200 { success: true, data: ChatMessage[] }
 * @response 403 { success: false, error: string } - Not a participant
 * @auth Bearer (thread participant)
 *
 * POST /api/threads/:id/messages
 *
 * Send a message to a thread.
 *
 * @body { body: string }
 * @response 201 { success: true, data: ChatMessage }
 * @response 403 { success: false, error: string } - Not a participant, or blocked
 * @auth Bearer (thread participant)
 */
router
  .route('/:id/messages')
  .get(
    requireAuth,
    walletRateLimit(),
    validateQuery(listMessagesQuerySchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const callerWallet = req.account!;
        const { before, limit } = req.query as unknown as z.infer<typeof listMessagesQuerySchema>;
        const messages = await getThreadMessages(
          req.params.id as string,
          callerWallet,
          before,
          limit,
        );
        res.json(ok(messages));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .post(
    requireAuth,
    walletRateLimit({ windowMs: 60_000, max: 20 }),
    validateBody(sendMessageSchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const callerWallet = req.account!;
        const { body } = req.body as z.infer<typeof sendMessageSchema>;
        const message = await sendMessage(req.params.id as string, callerWallet, body);
        res.status(201).json(ok(message));
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['GET', 'POST', 'HEAD']));

/**
 * POST /api/threads/:id/read
 *
 * Mark all messages in a thread as read for the caller.
 *
 * @response 204 Messages marked as read
 * @auth Bearer (thread participant)
 */
router
  .route('/:id/read')
  .post(
    requireAuth,
    walletRateLimit(),
    validateBody(emptyBodySchema),
    async (req: Request, res: Response): Promise<void> => {
      try {
        await markRead(req.params.id as string, req.account!);
        res.status(204).send();
      } catch (err: unknown) {
        const e = err as Error & { status?: number };
        res.status(e.status ?? 500).json(fail(e.message));
      }
    },
  )
  .all(methodNotAllowed(['POST']));

export default router;
