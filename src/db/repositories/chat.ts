/**
 * Repository: scout–player chat threads, messages, blocks and reports (#1833).
 *
 * `src/db/index.ts` re-exports every symbol below.
 *
 * Driver status: fully on `getDriver()` (async) — works on both SQLite and PostgreSQL.
 */
import { getDriver, timedQueryAsync } from '../query';

// ─── Chat thread helpers ──────────────────────────────────────────────────────

export interface ChatThreadRow {
  id: string;
  scout_wallet: string;
  player_id: string;
  created_at: number;
}

export async function getChatThread(id: string): Promise<ChatThreadRow | null> {
  const sql = 'SELECT * FROM chat_threads WHERE id = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<ChatThreadRow>(sql, [id])) ?? null,
  );
}

export async function getChatThreadByParticipants(
  scoutWallet: string,
  playerId: string,
): Promise<ChatThreadRow | null> {
  const sql = 'SELECT * FROM chat_threads WHERE scout_wallet = ? AND player_id = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<ChatThreadRow>(sql, [scoutWallet, playerId])) ?? null,
  );
}

export async function insertChatThread(
  id: string,
  scoutWallet: string,
  playerId: string,
  createdAt: number,
): Promise<ChatThreadRow> {
  const sql = `INSERT INTO chat_threads (id, scout_wallet, player_id, created_at) VALUES (?, ?, ?, ?)`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [id, scoutWallet, playerId, createdAt]));
  return { id, scout_wallet: scoutWallet, player_id: playerId, created_at: createdAt };
}

export async function getOrCreateThread(
  scoutWallet: string,
  playerId: string,
  newId: string,
): Promise<{ thread: ChatThreadRow; created: boolean }> {
  const existing = await getChatThreadByParticipants(scoutWallet, playerId);
  if (existing) return { thread: existing, created: false };
  const thread = await insertChatThread(newId, scoutWallet, playerId, Date.now());
  return { thread, created: true };
}

// ─── Chat message helpers ─────────────────────────────────────────────────────

export interface ChatMessageRow {
  id: string;
  thread_id: string;
  sender_wallet: string;
  body: string;
  status: string;
  created_at: number;
}

export async function insertChatMessage(
  id: string,
  threadId: string,
  senderWallet: string,
  body: string,
): Promise<ChatMessageRow> {
  const now = Date.now();
  const sql = `INSERT INTO chat_messages (id, thread_id, sender_wallet, body, status, created_at) VALUES (?, ?, ?, ?, 'sent', ?)`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [id, threadId, senderWallet, body, now]));
  return {
    id,
    thread_id: threadId,
    sender_wallet: senderWallet,
    body,
    status: 'sent',
    created_at: now,
  };
}

export async function getMessages(
  threadId: string,
  before?: number,
  limit = 30,
): Promise<ChatMessageRow[]> {
  const cap = Math.min(limit, 100);
  if (before !== undefined) {
    const sql = `SELECT * FROM chat_messages WHERE thread_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?`;
    return timedQueryAsync(sql, () =>
      getDriver().all<ChatMessageRow>(sql, [threadId, before, cap]),
    );
  }
  const sql = `SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?`;
  return timedQueryAsync(sql, () => getDriver().all<ChatMessageRow>(sql, [threadId, cap]));
}

export async function markMessagesRead(threadId: string, readerWallet: string): Promise<void> {
  const sql = `UPDATE chat_messages SET status = 'read' WHERE thread_id = ? AND sender_wallet != ? AND status != 'read'`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [threadId, readerWallet]));
}

// ─── Chat block helpers ───────────────────────────────────────────────────────

export interface ChatBlockRow {
  id: string;
  blocker_wallet: string;
  blocked_wallet: string;
  created_at: number;
}

export async function insertChatBlock(
  id: string,
  blockerWallet: string,
  blockedWallet: string,
): Promise<ChatBlockRow> {
  const now = Date.now();
  const sql = `INSERT INTO chat_blocks (id, blocker_wallet, blocked_wallet, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(blocker_wallet, blocked_wallet) DO NOTHING`;
  await timedQueryAsync(sql, () => getDriver().run(sql, [id, blockerWallet, blockedWallet, now]));
  return { id, blocker_wallet: blockerWallet, blocked_wallet: blockedWallet, created_at: now };
}

export async function removeChatBlock(id: string): Promise<void> {
  const sql = 'DELETE FROM chat_blocks WHERE id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [id]));
}

export async function getChatBlockById(id: string): Promise<ChatBlockRow | null> {
  const sql = 'SELECT * FROM chat_blocks WHERE id = ?';
  return timedQueryAsync(sql, async () => (await getDriver().get<ChatBlockRow>(sql, [id])) ?? null);
}

export async function getChatBlock(
  blockerWallet: string,
  blockedWallet: string,
): Promise<ChatBlockRow | null> {
  const sql = 'SELECT * FROM chat_blocks WHERE blocker_wallet = ? AND blocked_wallet = ?';
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get<ChatBlockRow>(sql, [blockerWallet, blockedWallet])) ?? null,
  );
}

export async function listChatBlocks(wallet: string): Promise<ChatBlockRow[]> {
  const sql = 'SELECT * FROM chat_blocks WHERE blocker_wallet = ? ORDER BY created_at DESC';
  return timedQueryAsync(sql, () => getDriver().all<ChatBlockRow>(sql, [wallet]));
}

export async function isChatBlocked(walletA: string, walletB: string): Promise<boolean> {
  const sql = `SELECT 1 FROM chat_blocks WHERE (blocker_wallet = ? AND blocked_wallet = ?) OR (blocker_wallet = ? AND blocked_wallet = ?) LIMIT 1`;
  return timedQueryAsync(
    sql,
    async () => (await getDriver().get(sql, [walletA, walletB, walletB, walletA])) !== undefined,
  );
}

// ─── Chat report helpers ──────────────────────────────────────────────────────

export interface ChatReportRow {
  id: string;
  reporter_wallet: string;
  reported_wallet: string;
  thread_id: string;
  reason: string;
  status: string;
  created_at: number;
}

export async function insertChatReport(
  id: string,
  reporterWallet: string,
  reportedWallet: string,
  threadId: string,
  reason: string,
): Promise<ChatReportRow> {
  const now = Date.now();
  const sql = `INSERT INTO chat_reports (id, reporter_wallet, reported_wallet, thread_id, reason, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)`;
  await timedQueryAsync(sql, () =>
    getDriver().run(sql, [id, reporterWallet, reportedWallet, threadId, reason, now]),
  );
  return {
    id,
    reporter_wallet: reporterWallet,
    reported_wallet: reportedWallet,
    thread_id: threadId,
    reason,
    status: 'pending',
    created_at: now,
  };
}

export async function listChatReports(status?: string): Promise<ChatReportRow[]> {
  if (status) {
    const sql = 'SELECT * FROM chat_reports WHERE status = ? ORDER BY created_at DESC';
    return timedQueryAsync(sql, () => getDriver().all<ChatReportRow>(sql, [status]));
  }
  const sql = 'SELECT * FROM chat_reports ORDER BY created_at DESC';
  return timedQueryAsync(sql, () => getDriver().all<ChatReportRow>(sql, []));
}

export async function updateReportStatus(id: string, status: string): Promise<void> {
  const sql = 'UPDATE chat_reports SET status = ? WHERE id = ?';
  await timedQueryAsync(sql, () => getDriver().run(sql, [status, id]));
}
