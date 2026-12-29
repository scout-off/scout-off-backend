import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../../src/app';

const SECRET = process.env.JWT_SECRET ?? 'test-secret';

const SCOUT_WALLET = 'GSCOUTWALLET1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const PLAYER_WALLET = 'GPLAYERWALLET2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_WALLET = 'GOTHERWALLET3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const PLAYER_ID = 'player-123';
const THREAD_ID = 'thread-abc';

jest.mock('../../src/db', () => ({
  hasContactUnlock: jest.fn().mockReturnValue(false),
  getChatThreadByParticipants: jest.fn().mockReturnValue(null),
  insertChatThread: jest.fn(),
  getOrCreateThread: jest.fn(),
  getChatThread: jest.fn().mockReturnValue(null),
  insertChatMessage: jest.fn(),
  getMessages: jest.fn().mockReturnValue([]),
  markMessagesRead: jest.fn(),
  isChatBlocked: jest.fn().mockReturnValue(false),
  getChatBlock: jest.fn().mockReturnValue(null),
}));

import {
  hasContactUnlock,
  getChatThread,
  getOrCreateThread,
  insertChatMessage,
  getMessages,
  isChatBlocked,
} from '../../src/db';

const mockHasContactUnlock = hasContactUnlock as jest.Mock;
const mockGetChatThread = getChatThread as jest.Mock;
const mockGetOrCreateThread = getOrCreateThread as jest.Mock;
const mockInsertChatMessage = insertChatMessage as jest.Mock;
const mockGetMessages = getMessages as jest.Mock;
const mockIsChatBlocked = isChatBlocked as jest.Mock;

function makeToken(wallet: string, role = 'scout'): string {
  return jwt.sign({ sub: wallet, role }, SECRET, { expiresIn: '1h' });
}

function makeThread(
  overrides: Partial<{ id: string; scout_wallet: string; player_id: string }> = {},
) {
  return {
    id: overrides.id ?? THREAD_ID,
    scout_wallet: overrides.scout_wallet ?? SCOUT_WALLET,
    player_id: overrides.player_id ?? PLAYER_ID,
    created_at: Date.now(),
  };
}

function makeMessage(threadId = THREAD_ID, senderWallet = SCOUT_WALLET) {
  return {
    id: 'msg-1',
    thread_id: threadId,
    sender_wallet: senderWallet,
    body: 'Hello',
    status: 'sent',
    created_at: Date.now(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockHasContactUnlock.mockReturnValue(false);
  mockGetChatThread.mockReturnValue(null);
  mockGetOrCreateThread.mockReturnValue({ thread: makeThread(), created: false });
  mockInsertChatMessage.mockReturnValue(makeMessage());
  mockGetMessages.mockReturnValue([]);
  mockIsChatBlocked.mockReturnValue(false);
});

// ─── POST /api/threads ────────────────────────────────────────────────────────

describe('POST /api/threads', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app)
      .post('/api/threads')
      .send({ scoutWallet: SCOUT_WALLET, playerId: PLAYER_ID });
    expect(res.status).toBe(401);
  });

  it('returns 403 when no contact_unlock exists', async () => {
    mockHasContactUnlock.mockReturnValue(false);
    const res = await request(app)
      .post('/api/threads')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ scoutWallet: SCOUT_WALLET, playerId: PLAYER_ID });
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/unlock/i);
  });

  it('returns 200 when thread already exists', async () => {
    mockHasContactUnlock.mockReturnValue(true);
    mockGetOrCreateThread.mockReturnValue({ thread: makeThread(), created: false });
    const res = await request(app)
      .post('/api/threads')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ scoutWallet: SCOUT_WALLET, playerId: PLAYER_ID });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(THREAD_ID);
  });

  it('returns 201 when a new thread is created', async () => {
    mockHasContactUnlock.mockReturnValue(true);
    mockGetOrCreateThread.mockReturnValue({ thread: makeThread(), created: true });
    const res = await request(app)
      .post('/api/threads')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ scoutWallet: SCOUT_WALLET, playerId: PLAYER_ID });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
  });

  it('returns 400 when scoutWallet is missing', async () => {
    const res = await request(app)
      .post('/api/threads')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ playerId: PLAYER_ID });
    expect(res.status).toBe(400);
  });

  it('returns 400 when playerId is missing', async () => {
    const res = await request(app)
      .post('/api/threads')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ scoutWallet: SCOUT_WALLET });
    expect(res.status).toBe(400);
  });
});

// ─── GET /api/threads/:id/messages ────────────────────────────────────────────

describe('GET /api/threads/:id/messages', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get(`/api/threads/${THREAD_ID}/messages`);
    expect(res.status).toBe(401);
  });

  it('returns 404 when thread does not exist', async () => {
    mockGetChatThread.mockReturnValue(null);
    const res = await request(app)
      .get(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(404);
  });

  it('returns 403 when caller is not a thread participant', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    const res = await request(app)
      .get(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(OTHER_WALLET)}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/participant/i);
  });

  it('returns 200 with messages for a scout participant', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    mockGetMessages.mockReturnValue([makeMessage()]);
    const res = await request(app)
      .get(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
  });

  it('returns 200 with messages for the player participant', async () => {
    // Player's wallet matches thread's player_id
    mockGetChatThread.mockReturnValue(makeThread({ player_id: PLAYER_WALLET }));
    mockGetMessages.mockReturnValue([makeMessage(THREAD_ID, PLAYER_WALLET)]);
    const res = await request(app)
      .get(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(PLAYER_WALLET, 'player')}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
  });

  it('supports cursor pagination via ?before=', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    mockGetMessages.mockReturnValue([makeMessage()]);
    const res = await request(app)
      .get(`/api/threads/${THREAD_ID}/messages?before=9999999999&limit=10`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(mockGetMessages).toHaveBeenCalledWith(THREAD_ID, 9999999999, 10);
  });
});

// ─── POST /api/threads/:id/messages ───────────────────────────────────────────

describe('POST /api/threads/:id/messages', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .send({ body: 'Hello' });
    expect(res.status).toBe(401);
  });

  it('returns 404 when thread does not exist', async () => {
    mockGetChatThread.mockReturnValue(null);
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ body: 'Hello' });
    expect(res.status).toBe(404);
  });

  it('returns 403 when caller is not a participant', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(OTHER_WALLET)}`)
      .send({ body: 'Hello' });
    expect(res.status).toBe(403);
  });

  it('returns 403 when messaging is blocked', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    mockIsChatBlocked.mockReturnValue(true);
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ body: 'Hello' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/blocked/i);
  });

  it('returns 400 when body is empty', async () => {
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ body: '' });
    expect(res.status).toBe(400);
  });

  it('returns 400 when body exceeds 2000 characters', async () => {
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ body: 'x'.repeat(2001) });
    expect(res.status).toBe(400);
  });

  it('returns 201 on a successful message send', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    mockIsChatBlocked.mockReturnValue(false);
    mockInsertChatMessage.mockReturnValue(makeMessage());
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/messages`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ body: 'Hello!' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('sent');
  });
});

// ─── POST /api/threads/:id/read ───────────────────────────────────────────────

describe('POST /api/threads/:id/read', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).post(`/api/threads/${THREAD_ID}/read`);
    expect(res.status).toBe(401);
  });

  it('returns 404 when thread does not exist', async () => {
    mockGetChatThread.mockReturnValue(null);
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/read`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(404);
  });

  it('returns 403 when caller is not a participant', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/read`)
      .set('Authorization', `Bearer ${makeToken(OTHER_WALLET)}`);
    expect(res.status).toBe(403);
  });

  it('returns 204 on success', async () => {
    mockGetChatThread.mockReturnValue(makeThread());
    const res = await request(app)
      .post(`/api/threads/${THREAD_ID}/read`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(204);
  });
});
