import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createAdminRouter } from './admin';
import { db } from '../db';

vi.mock('../db', () => ({
  db: {
    query: vi.fn(),
  },
}));

describe('GET /api/admin/events', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use('/api/admin', createAdminRouter());
  });

  it('returns created_at_iso matching the raw created_at timestamp', async () => {
    const rawCreatedAt = 1700000000000; // milliseconds since epoch
    (db.query as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      rows: [
        {
          id: 'evt_1',
          type: 'user.created',
          created_at: rawCreatedAt,
        },
      ],
    });

    const res = await request(app).get('/api/admin/events');

    expect(res.status).toBe(200);
    expect(res.body.events).toHaveLength(1);
    const event = res.body.events[0];
    expect(event.created_at).toBe(rawCreatedAt);
    expect(event.created_at_iso).toBe(new Date(rawCreatedAt).toISOString());
  });

  it('returns created_at_iso for multiple events', async () => {
    const timestamps = [1700000000000, 1700000001000];
    (db.query as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      rows: timestamps.map((created_at, i) => ({
        id: `evt_${i}`,
        type: 'test.event',
        created_at,
      })),
    });

    const res = await request(app).get('/api/admin/events');

    expect(res.status).toBe(200);
    expect(res.body.events).toHaveLength(2);
    res.body.events.forEach((event: { created_at: number; created_at_iso: string }, i: number) => {
      expect(event.created_at_iso).toBe(new Date(timestamps[i]).toISOString());
    });
  });
});
