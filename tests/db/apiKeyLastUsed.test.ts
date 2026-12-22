/**
 * Debounced API key last-used tracking (#675).
 *
 * Runs against the real migrated in-memory SQLite database (tests/setup.ts) so
 * it exercises the actual `last_used_at` column and the debounce predicate in
 * touchApiKeyLastUsed().
 */
import * as db from '../../src/db';
import { getDriver } from '../../src/db/query';
import { generateApiKey } from '../../src/controllers/apiKeyController';

const SCOUT = 'GAAKO6EK5AIJWZH7ITXBFZTPASYKPY3YVMFVFVD5UDG2C6NUIXTT7BE3';

async function issueKey(): Promise<number> {
  const { keyHash, lookupHash } = generateApiKey();
  return db.insertApiKey({
    key_hash: keyHash,
    scout_wallet: SCOUT,
    label: 'last-used-fixture',
    created_at: Math.floor(Date.now() / 1000),
    lookup_hash: lookupHash,
  });
}

async function readLastUsed(id: number): Promise<number | null> {
  const row = await getDriver().get<{ last_used_at: number | null }>(
    'SELECT last_used_at FROM api_keys WHERE id = ?',
    [id],
  );
  return row?.last_used_at ?? null;
}

afterEach(() => {
  jest.useRealTimers();
});

describe('touchApiKeyLastUsed debounce (#675)', () => {
  it('writes the timestamp on the first touch of a never-used key', async () => {
    const id = await issueKey();
    expect(await readLastUsed(id)).toBeNull();

    await db.touchApiKeyLastUsed(id);

    expect(await readLastUsed(id)).toBe(Math.floor(Date.now() / 1000));
  });

  it('skips the write when the stored timestamp is already recent', async () => {
    const id = await issueKey();
    const recent = Math.floor(Date.now() / 1000) - 30;
    await getDriver().run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [recent, id]);

    await db.touchApiKeyLastUsed(id);
    await db.touchApiKeyLastUsed(id);
    await db.touchApiKeyLastUsed(id);

    expect(await readLastUsed(id)).toBe(recent);
  });

  it('writes again once the stored timestamp is older than the debounce window', async () => {
    const id = await issueKey();
    const stale =
      Math.floor(Date.now() / 1000) - db.API_KEY_LAST_USED_DEBOUNCE_SECONDS - 60;
    await getDriver().run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [stale, id]);

    await db.touchApiKeyLastUsed(id);

    expect(await readLastUsed(id)).toBe(Math.floor(Date.now() / 1000));
  });
});
