import request from 'supertest';
import app from '../../src/app';

describe('GET /api/events/schemas', () => {
  it('lists every published schema with a URL that serves it', async () => {
    const res = await request(app).get('/api/events/schemas');
    expect(res.status).toBe(200);
    expect(res.body.schemas.map((s: { name: string }) => s.name)).toEqual(
      expect.arrayContaining(['envelope', 'player_registered', 'milestone_approved']),
    );
    for (const { url, $id } of res.body.schemas) {
      const schema = await request(app).get(url);
      expect(schema.status).toBe(200);
      expect(JSON.parse(schema.text).$id).toBe($id);
    }
  });

  it('serves a bare event name as its first version', async () => {
    const bare = await request(app).get('/api/events/schemas/player_registered');
    const versioned = await request(app).get('/api/events/schemas/player_registered.v1');
    expect(bare.status).toBe(200);
    expect(bare.text).toBe(versioned.text);
  });

  it.each(['does_not_exist', '..%2F..%2Fpackage'])('returns 404 for %s', async (name) => {
    const res = await request(app).get(`/api/events/schemas/${name}`);
    expect(res.status).toBe(404);
  });
});
