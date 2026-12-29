import { createId } from '@paralleldrive/cuid2';
import {
  getChatThread,
  getChatThreadByParticipants,
  getOrCreateThread,
  insertChatMessage,
  getMessages as dbGetMessages,
  markMessagesRead as dbMarkMessagesRead,
  insertChatBlock,
  removeChatBlock,
  getChatBlockById,
  getChatBlock,
  listChatBlocks as dbListChatBlocks,
  isChatBlocked,
  insertChatReport,
  listChatReports as dbListChatReports,
  updateReportStatus as dbUpdateReportStatus,
  hasContactUnlock,
  ChatThreadRow,
  ChatMessageRow,
  ChatBlockRow,
  ChatReportRow,
} from '../db';

const MAX_BODY_LENGTH = 2000;

/** Escape HTML special characters to prevent injection in stored message bodies. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Check whether a wallet is a participant (scout or player wallet) in a thread. */
function isParticipant(thread: ChatThreadRow, wallet: string): boolean {
  return thread.scout_wallet === wallet || thread.player_id === wallet;
}

// ─── Rate limiter ─────────────────────────────────────────────────────────────

interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const msgRateLimitHits = new Map<string, RateLimitEntry>();
const MSG_WINDOW_MS = 60_000;
const MSG_MAX = 20;

function checkMessageRateLimit(wallet: string): boolean {
  const now = Date.now();
  const entry = msgRateLimitHits.get(wallet);
  if (!entry || now >= entry.resetAt) {
    msgRateLimitHits.set(wallet, { count: 1, resetAt: now + MSG_WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= MSG_MAX;
}

// ─── Thread operations ────────────────────────────────────────────────────────

/**
 * Return an existing thread for (scoutWallet, playerId) or create one.
 * Throws 403 if no contact_unlock exists for the pair.
 */
export async function createOrGetThread(
  scoutWallet: string,
  playerId: string,
): Promise<{ thread: ChatThreadRow; created: boolean }> {
  if (!(await hasContactUnlock(scoutWallet, playerId))) {
    const err = new Error('Contact must be unlocked before messaging') as Error & {
      status: number;
    };
    err.status = 403;
    throw err;
  }
  return getOrCreateThread(scoutWallet, playerId, createId());
}

// ─── Message operations ───────────────────────────────────────────────────────

export async function sendMessage(
  threadId: string,
  senderWallet: string,
  body: string,
): Promise<ChatMessageRow> {
  const thread = await getChatThread(threadId);
  if (!thread) {
    const err = new Error('Thread not found') as Error & { status: number };
    err.status = 404;
    throw err;
  }

  if (!isParticipant(thread, senderWallet)) {
    const err = new Error('Not a participant in this thread') as Error & { status: number };
    err.status = 403;
    throw err;
  }

  if (await isChatBlocked(thread.scout_wallet, thread.player_id)) {
    const err = new Error('Messaging is blocked') as Error & { status: number };
    err.status = 403;
    throw err;
  }

  if (!checkMessageRateLimit(senderWallet)) {
    const err = new Error('Too many messages, please try again later') as Error & {
      status: number;
    };
    err.status = 429;
    throw err;
  }

  if (!body || body.trim().length === 0) {
    const err = new Error('Message body cannot be empty') as Error & { status: number };
    err.status = 400;
    throw err;
  }

  if (body.length > MAX_BODY_LENGTH) {
    const err = new Error(`Message body must not exceed ${MAX_BODY_LENGTH} characters`) as Error & {
      status: number;
    };
    err.status = 400;
    throw err;
  }

  const safeBody = escapeHtml(body);
  return insertChatMessage(createId(), threadId, senderWallet, safeBody);
}

export async function getThreadMessages(
  threadId: string,
  callerWallet: string,
  before?: number,
  limit = 30,
): Promise<ChatMessageRow[]> {
  const thread = await getChatThread(threadId);
  if (!thread) {
    const err = new Error('Thread not found') as Error & { status: number };
    err.status = 404;
    throw err;
  }

  if (!isParticipant(thread, callerWallet)) {
    const err = new Error('Not a participant in this thread') as Error & { status: number };
    err.status = 403;
    throw err;
  }

  return dbGetMessages(threadId, before, limit);
}

export async function markRead(threadId: string, readerWallet: string): Promise<void> {
  const thread = await getChatThread(threadId);
  if (!thread) {
    const err = new Error('Thread not found') as Error & { status: number };
    err.status = 404;
    throw err;
  }

  if (!isParticipant(thread, readerWallet)) {
    const err = new Error('Not a participant in this thread') as Error & { status: number };
    err.status = 403;
    throw err;
  }

  await dbMarkMessagesRead(threadId, readerWallet);
}

// ─── Block operations ─────────────────────────────────────────────────────────

export async function blockUser(
  blockerWallet: string,
  blockedWallet: string,
): Promise<ChatBlockRow> {
  if (blockerWallet === blockedWallet) {
    const err = new Error('Cannot block yourself') as Error & { status: number };
    err.status = 400;
    throw err;
  }
  return insertChatBlock(createId(), blockerWallet, blockedWallet);
}

export async function unblockUser(blockId: string, callerWallet: string): Promise<void> {
  const block = await getChatBlockById(blockId);
  if (!block) {
    const err = new Error('Block not found') as Error & { status: number };
    err.status = 404;
    throw err;
  }
  if (block.blocker_wallet !== callerWallet) {
    const err = new Error('Not authorized to remove this block') as Error & { status: number };
    err.status = 403;
    throw err;
  }
  await removeChatBlock(blockId);
}

export async function getBlockStatus(
  callerWallet: string,
  otherWallet: string,
): Promise<{ blocked: boolean; blockedBy: boolean }> {
  const blocked = (await getChatBlock(callerWallet, otherWallet)) !== null;
  const blockedBy = (await getChatBlock(otherWallet, callerWallet)) !== null;
  return { blocked, blockedBy };
}

export async function listBlocks(callerWallet: string): Promise<ChatBlockRow[]> {
  return dbListChatBlocks(callerWallet);
}

// ─── Report operations ────────────────────────────────────────────────────────

export async function reportUser(
  reporterWallet: string,
  reportedWallet: string,
  threadId: string,
  reason: string,
): Promise<ChatReportRow> {
  if (reporterWallet === reportedWallet) {
    const err = new Error('Cannot report yourself') as Error & { status: number };
    err.status = 400;
    throw err;
  }
  return insertChatReport(createId(), reporterWallet, reportedWallet, threadId, reason);
}

export async function listReports(status?: string): Promise<ChatReportRow[]> {
  return dbListChatReports(status);
}

export async function resolveReport(id: string, status: string): Promise<void> {
  await dbUpdateReportStatus(id, status);
}
