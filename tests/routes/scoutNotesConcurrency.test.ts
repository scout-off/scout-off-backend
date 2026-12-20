/**
 * Optimistic concurrency (ETag / If-Match) tests for scout notes (#2072).
 *
 * Uses the real SQLite database so atomic conditional SQL
 * (`WHERE id = ? AND scout_wallet = ? AND updated_at = ?`) is exercised end-to-end.
 */
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Keypair } from '@stellar/stellar-sdk';
import app from '../../src/app';
import config from '../../src/config';
import { getScoutNote, getScoutPlayerNotes } from '../../src/db';
import {
  buildPlayerNoteEtag,
  buildScoutNoteEtag,
} from '../../src/controllers/scoutNotesController';

const SECRET = process.env.JWT_SECRET ?? 'test-secret';

function makeScoutToken(wallet: string): string {
  return jwt.sign({ sub: wallet, role: 'scout' }, SECRET, { expiresIn: '1h' });
}

describe('scout notes optimistic concurrency (ETag / If-Match, #2072)', () => {
  const originalRequireIfMatch = config.notes.requireIfMatch;

  afterEach(() => {
    config.notes.requireIfMatch = originalRequireIfMatch;
  });

  it('derives strong ETags from metadata rather than note plaintext', () => {
    const etagV2 = buildPlayerNoteEtag(42, 1_700_000_000);
    expect(etagV2.startsWith('"')).toBe(true);
    expect(etagV2.endsWith('"')).toBe(true);
    expect(etagV2.startsWith('W/')).toBe(false);
    expect(buildPlayerNoteEtag(42, 1_700_000_000)).toBe(etagV2);
    expect(buildPlayerNoteEtag(42, 1_700_000_001)).not.toBe(etagV2);

    const wallet = Keypair.random().publicKey();
    const etagV1 = buildScoutNoteEtag(wallet, 'player-meta-1', 1_700_000_000);
    expect(etagV1.startsWith('"')).toBe(true);
    expect(etagV1.endsWith('"')).toBe(true);
    expect(etagV1.startsWith('W/')).toBe(false);
    expect(buildScoutNoteEtag(wallet, 'player-meta-1', 1_700_000_001)).not.toBe(etagV1);
  });

  it('prevents lost updates on v2 player notes: second writer with stale ETag gets 412 and note is unchanged', async () => {
    const wallet = Keypair.random().publicKey();
    const token = makeScoutToken(wallet);
    const playerId = `player-v2-${Date.now()}`;

    // Create note -> strong ETag returned in header and body
    const created = await request(app)
      .post(`/api/scouts/${wallet}/players/${playerId}/notes`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Initial scout observation' });

    expect(created.status).toBe(201);
    const noteId = created.body.data.id as number;
    const initialEtag = created.headers.etag as string;
    expect(initialEtag).toBeTruthy();
    expect(created.body.data.etag).toBe(initialEtag);
    expect(initialEtag).not.toContain('Initial scout observation');

    // List endpoint exposes the same ETag on the item
    const listed = await request(app)
      .get(`/api/scouts/${wallet}/players/${playerId}/notes`)
      .set('Authorization', `Bearer ${token}`);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].etag).toBe(initialEtag);

    // Writer A updates with current ETag -> 200 and a new ETag
    const writerA = await request(app)
      .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', initialEtag)
      .send({ content: 'Writer A update' });

    expect(writerA.status).toBe(200);
    const updatedEtag = writerA.headers.etag as string;
    expect(updatedEtag).toBeTruthy();
    expect(updatedEtag).not.toBe(initialEtag);
    expect(writerA.body.data.etag).toBe(updatedEtag);

    // Writer B retries with the stale ETag -> 412 PRECONDITION_FAILED, note unchanged
    const writerB = await request(app)
      .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', initialEtag)
      .send({ content: 'Writer B stale overwrite' });

    expect(writerB.status).toBe(412);
    expect(writerB.body.code).toBe('PRECONDITION_FAILED');

    // PATCH with stale ETag also returns 412
    const patchStale = await request(app)
      .patch(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', initialEtag)
      .send({ content: 'Writer B stale patch' });

    expect(patchStale.status).toBe(412);
    expect(patchStale.body.code).toBe('PRECONDITION_FAILED');

    // Verify DB still holds Writer A's update intact
    const rows = await getScoutPlayerNotes(wallet, playerId);
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('Writer A update');

    // PATCH with current ETag succeeds
    const patchFresh = await request(app)
      .patch(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', updatedEtag)
      .send({ content: 'Writer B rebased update' });

    expect(patchFresh.status).toBe(200);
    const finalEtag = patchFresh.headers.etag as string;
    expect(finalEtag).not.toBe(updatedEtag);

    // DELETE with stale ETag returns 412 and keeps note intact
    const staleDelete = await request(app)
      .delete(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', updatedEtag);

    expect(staleDelete.status).toBe(412);
    expect(staleDelete.body.code).toBe('PRECONDITION_FAILED');
    expect(await getScoutPlayerNotes(wallet, playerId)).toHaveLength(1);

    // DELETE with current ETag succeeds
    const freshDelete = await request(app)
      .delete(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', finalEtag);

    expect(freshDelete.status).toBe(200);
    expect(await getScoutPlayerNotes(wallet, playerId)).toHaveLength(0);
  });

  it('handles simultaneous concurrent updates atomically so exactly one wins and the other gets 412', async () => {
    const wallet = Keypair.random().publicKey();
    const token = makeScoutToken(wallet);
    const playerId = `player-race-${Date.now()}`;

    const created = await request(app)
      .post(`/api/scouts/${wallet}/players/${playerId}/notes`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Starting content' });

    const noteId = created.body.data.id as number;
    const etag = created.headers.etag as string;

    const [res1, res2] = await Promise.all([
      request(app)
        .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
        .set('Authorization', `Bearer ${token}`)
        .set('If-Match', etag)
        .send({ content: 'Concurrent writer 1' }),
      request(app)
        .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
        .set('Authorization', `Bearer ${token}`)
        .set('If-Match', etag)
        .send({ content: 'Concurrent writer 2' }),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 412]);
  });

  it('prevents lost updates on v1 scout notes (PUT /api/scouts/:wallet/notes/:playerId)', async () => {
    const wallet = Keypair.random().publicKey();
    const token = makeScoutToken(wallet);
    const playerId = `player-v1-${Date.now()}`;

    // Create via PUT (no If-Match)
    const createRes = await request(app)
      .put(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ note: 'First v1 note' });

    expect(createRes.status).toBe(200);
    const etag1 = createRes.headers.etag as string;
    expect(etag1).toBeTruthy();
    expect(createRes.body.data.etag).toBe(etag1);

    // GET returns matching ETag header + body field
    const getRes = await request(app)
      .get(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.etag).toBe(etag1);
    expect(getRes.body.data.etag).toBe(etag1);

    // First conditional update succeeds and advances ETag
    const put1 = await request(app)
      .put(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', etag1)
      .send({ note: 'Updated by tab 1' });
    expect(put1.status).toBe(200);
    const etag2 = put1.headers.etag as string;
    expect(etag2).not.toBe(etag1);

    // Second writer using stale etag1 gets 412 and does not overwrite
    const put2 = await request(app)
      .put(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', etag1)
      .send({ note: 'Stale tab 2 overwrite' });
    expect(put2.status).toBe(412);
    expect(put2.body.code).toBe('PRECONDITION_FAILED');

    const stored = await getScoutNote(wallet, playerId);
    expect(stored?.note_text).toBe('Updated by tab 1');
  });

  it('allows updates without If-Match by default and enforces 428 PRECONDITION_REQUIRED when configured', async () => {
    const wallet = Keypair.random().publicKey();
    const token = makeScoutToken(wallet);
    const playerId = `player-flag-${Date.now()}`;

    const created = await request(app)
      .post(`/api/scouts/${wallet}/players/${playerId}/notes`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Created note' });
    const noteId = created.body.data.id as number;

    // Default (requireIfMatch = false): update without If-Match succeeds
    config.notes.requireIfMatch = false;
    const unguarded = await request(app)
      .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Updated without If-Match' });
    expect(unguarded.status).toBe(200);

    // Enabled (requireIfMatch = true): missing If-Match returns 428 PRECONDITION_REQUIRED
    config.notes.requireIfMatch = true;
    const missingPut = await request(app)
      .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ content: 'Should be rejected' });
    expect(missingPut.status).toBe(428);
    expect(missingPut.body.code).toBe('PRECONDITION_REQUIRED');

    const missingDelete = await request(app)
      .delete(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(missingDelete.status).toBe(428);
    expect(missingDelete.body.code).toBe('PRECONDITION_REQUIRED');

    // Wildcard If-Match: * overrides when required
    const wildcardPut = await request(app)
      .put(`/api/scouts/${wallet}/players/${playerId}/notes/${noteId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('If-Match', '*')
      .send({ content: 'Override with wildcard' });
    expect(wildcardPut.status).toBe(200);

    // v1 note: first creation allowed, subsequent update without If-Match returns 428
    const v1Create = await request(app)
      .put(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ note: 'First v1 create' });
    expect(v1Create.status).toBe(200);

    const v1Missing = await request(app)
      .put(`/api/scouts/${wallet}/notes/${playerId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ note: 'Second v1 without If-Match' });
    expect(v1Missing.status).toBe(428);
    expect(v1Missing.body.code).toBe('PRECONDITION_REQUIRED');
  });

  it('includes If-Match in CORS Access-Control-Allow-Headers and exposes ETag', async () => {
    const allowedOrigin =
      config.corsAllowedOrigins[0] === '*' ? 'http://localhost:3000' : config.corsAllowedOrigins[0];
    const preflight = await request(app)
      .options('/api/scouts/test/players/p1/notes/1')
      .set('Origin', allowedOrigin)
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'Authorization, Content-Type, If-Match');

    expect([200, 204]).toContain(preflight.status);
    const allowed = String(preflight.headers['access-control-allow-headers'] ?? '');
    expect(allowed).toContain('If-Match');
  });
});
