import request from 'supertest';
import jwt from 'jsonwebtoken';
import app from '../../src/app';

const SECRET = process.env.JWT_SECRET ?? 'test-secret';

const SCOUT_WALLET = 'GSCOUTWALLET1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_WALLET = 'GOTHERWALLET3AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const BLOCK_ID = 'block-xyz';
const THREAD_ID = 'thread-abc';
const REPORT_ID = 'report-123';

jest.mock('../../src/db', () => ({
  listChatBlocks: jest.fn().mockReturnValue([]),
  insertChatBlock: jest.fn(),
  removeChatBlock: jest.fn(),
  getChatBlockById: jest.fn().mockReturnValue(null),
  getChatBlock: jest.fn().mockReturnValue(null),
  isChatBlocked: jest.fn().mockReturnValue(false),
  insertChatReport: jest.fn(),
  listChatReports: jest.fn().mockReturnValue([]),
  updateReportStatus: jest.fn(),
}));

import {
  listChatBlocks,
  insertChatBlock,
  getChatBlockById,
  getChatBlock,
  insertChatReport,
  listChatReports,
} from '../../src/db';

const mockListChatBlocks = listChatBlocks as jest.Mock;
const mockInsertChatBlock = insertChatBlock as jest.Mock;
const mockGetChatBlockById = getChatBlockById as jest.Mock;
const mockGetChatBlock = getChatBlock as jest.Mock;
const mockInsertChatReport = insertChatReport as jest.Mock;
const mockListChatReports = listChatReports as jest.Mock;

function makeToken(wallet: string, role = 'scout'): string {
  return jwt.sign({ sub: wallet, role }, SECRET, { expiresIn: '1h' });
}

function makeBlock(overrides: Partial<{ id: string; blocker_wallet: string; blocked_wallet: string }> = {}) {
  return {
    id: overrides.id ?? BLOCK_ID,
    blocker_wallet: overrides.blocker_wallet ?? SCOUT_WALLET,
    blocked_wallet: overrides.blocked_wallet ?? OTHER_WALLET,
    created_at: Date.now(),
  };
}

function makeReport(status = 'pending') {
  return {
    id: REPORT_ID,
    reporter_wallet: SCOUT_WALLET,
    reported_wallet: OTHER_WALLET,
    thread_id: THREAD_ID,
    reason: 'spam',
    status,
    created_at: Date.now(),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockListChatBlocks.mockReturnValue([]);
  mockInsertChatBlock.mockReturnValue(makeBlock());
  mockGetChatBlockById.mockReturnValue(null);
  mockGetChatBlock.mockReturnValue(null);
  mockInsertChatReport.mockReturnValue(makeReport());
  mockListChatReports.mockReturnValue([]);
});

// ─── GET /api/moderation/blocks ───────────────────────────────────────────────

describe('GET /api/moderation/blocks', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get('/api/moderation/blocks');
    expect(res.status).toBe(401);
  });

  it('returns 200 with an empty list when caller has no blocks', async () => {
    mockListChatBlocks.mockReturnValue([]);
    const res = await request(app)
      .get('/api/moderation/blocks')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('returns 200 with the caller\'s blocks', async () => {
    mockListChatBlocks.mockReturnValue([makeBlock()]);
    const res = await request(app)
      .get('/api/moderation/blocks')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(BLOCK_ID);
  });
});

// ─── POST /api/moderation/blocks ─────────────────────────────────────────────

describe('POST /api/moderation/blocks', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app)
      .post('/api/moderation/blocks')
      .send({ targetWallet: OTHER_WALLET });
    expect(res.status).toBe(401);
  });

  it('returns 400 when targetWallet is missing', async () => {
    const res = await request(app)
      .post('/api/moderation/blocks')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({});
    expect(res.status).toBe(400);
  });

  it('returns 400 when blocking yourself', async () => {
    const res = await request(app)
      .post('/api/moderation/blocks')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ targetWallet: SCOUT_WALLET });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/yourself/i);
  });

  it('returns 201 on successful block', async () => {
    mockInsertChatBlock.mockReturnValue(makeBlock());
    const res = await request(app)
      .post('/api/moderation/blocks')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ targetWallet: OTHER_WALLET });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.blocker_wallet).toBe(SCOUT_WALLET);
  });
});

// ─── DELETE /api/moderation/blocks/:id ───────────────────────────────────────

describe('DELETE /api/moderation/blocks/:id', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).delete(`/api/moderation/blocks/${BLOCK_ID}`);
    expect(res.status).toBe(401);
  });

  it('returns 404 when block does not exist', async () => {
    mockGetChatBlockById.mockReturnValue(null);
    const res = await request(app)
      .delete(`/api/moderation/blocks/${BLOCK_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(404);
  });

  it('returns 403 when caller is not the blocker', async () => {
    mockGetChatBlockById.mockReturnValue(makeBlock({ blocker_wallet: OTHER_WALLET }));
    const res = await request(app)
      .delete(`/api/moderation/blocks/${BLOCK_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/authorized/i);
  });

  it('returns 204 on successful unblock', async () => {
    mockGetChatBlockById.mockReturnValue(makeBlock());
    const res = await request(app)
      .delete(`/api/moderation/blocks/${BLOCK_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(204);
  });
});

// ─── GET /api/moderation/blocks/status ───────────────────────────────────────

describe('GET /api/moderation/blocks/status', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get('/api/moderation/blocks/status?target=wallet');
    expect(res.status).toBe(401);
  });

  it('returns 400 when target query param is missing', async () => {
    const res = await request(app)
      .get('/api/moderation/blocks/status')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(400);
  });

  it('returns 200 with { blocked: false, blockedBy: false } when no blocks exist', async () => {
    mockGetChatBlock.mockReturnValue(null);
    const res = await request(app)
      .get(`/api/moderation/blocks/status?target=${OTHER_WALLET}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ blocked: false, blockedBy: false });
  });

  it('returns blocked: true when caller has blocked the target', async () => {
    mockGetChatBlock.mockImplementation((blocker: string) => {
      if (blocker === SCOUT_WALLET) return makeBlock();
      return null;
    });
    const res = await request(app)
      .get(`/api/moderation/blocks/status?target=${OTHER_WALLET}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`);
    expect(res.status).toBe(200);
    expect(res.body.data.blocked).toBe(true);
  });
});

// ─── POST /api/moderation/reports ────────────────────────────────────────────

describe('POST /api/moderation/reports', () => {
  const VALID_BODY = {
    reportedWallet: OTHER_WALLET,
    threadId: THREAD_ID,
    reason: 'Sending spam',
  };

  it('returns 401 when no token is provided', async () => {
    const res = await request(app)
      .post('/api/moderation/reports')
      .send(VALID_BODY);
    expect(res.status).toBe(401);
  });

  it('returns 400 when reason is missing', async () => {
    const res = await request(app)
      .post('/api/moderation/reports')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ reportedWallet: OTHER_WALLET, threadId: THREAD_ID });
    expect(res.status).toBe(400);
  });

  it('returns 400 when reporting yourself', async () => {
    const res = await request(app)
      .post('/api/moderation/reports')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send({ ...VALID_BODY, reportedWallet: SCOUT_WALLET });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/yourself/i);
  });

  it('returns 201 on a successful report', async () => {
    mockInsertChatReport.mockReturnValue(makeReport());
    const res = await request(app)
      .post('/api/moderation/reports')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET)}`)
      .send(VALID_BODY);
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('pending');
  });
});

// ─── GET /api/moderation/reports (admin) ─────────────────────────────────────

describe('GET /api/moderation/reports', () => {
  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get('/api/moderation/reports');
    expect(res.status).toBe(401);
  });

  it('returns 403 when caller is not admin', async () => {
    const res = await request(app)
      .get('/api/moderation/reports')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'scout')}`);
    expect(res.status).toBe(403);
  });

  it('returns 200 with reports for admin', async () => {
    mockListChatReports.mockReturnValue([makeReport()]);
    const res = await request(app)
      .get('/api/moderation/reports')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'admin')}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].reason).toBe('spam');
  });

  it('filters reports by status when ?status= is provided', async () => {
    mockListChatReports.mockReturnValue([makeReport('resolved')]);
    const res = await request(app)
      .get('/api/moderation/reports?status=resolved')
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'admin')}`);
    expect(res.status).toBe(200);
    expect(mockListChatReports).toHaveBeenCalledWith('resolved');
  });
});

// ─── PATCH /api/moderation/reports/:id (admin) ───────────────────────────────

describe('PATCH /api/moderation/reports/:id', () => {
  it('returns 403 when caller is not admin', async () => {
    const res = await request(app)
      .patch(`/api/moderation/reports/${REPORT_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'scout')}`)
      .send({ status: 'resolved' });
    expect(res.status).toBe(403);
  });

  it('returns 400 when status is invalid', async () => {
    const res = await request(app)
      .patch(`/api/moderation/reports/${REPORT_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'admin')}`)
      .send({ status: 'invalid-status' });
    expect(res.status).toBe(400);
  });

  it('returns 204 on a successful status update', async () => {
    const res = await request(app)
      .patch(`/api/moderation/reports/${REPORT_ID}`)
      .set('Authorization', `Bearer ${makeToken(SCOUT_WALLET, 'admin')}`)
      .send({ status: 'resolved' });
    expect(res.status).toBe(204);
  });
});
