/**
 * Unit tests for the wallet token sessions repository
 * (src/db/repositories/walletTokenSessions.ts).
 *
 * The driver is mocked so the tests exercise the repository's SQL wiring,
 * expiry filtering and timestamp handling without a live database.
 */
import { getDriver } from '../../src/db/query';
import {
  recordTokenSession,
  markTokenSuperseded,
  revokeSessions,
  getActiveSessions,
  setTokensValidAfter,
  getTokensValidAfter,
} from '../../src/db/repositories/walletTokenSessions';

jest.mock('../../src/db/query', () => ({
  getDriver: jest.fn(),
  timedQueryAsync: jest.fn(async (_sql: string, fn: () => Promise<unknown>) => fn()),
}));

const mockRun = jest.fn();
const mockAll = jest.fn();
const mockGet = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  (getDriver as jest.Mock).mockReturnValue({
    run: mockRun,
    all: mockAll,
    get: mockGet,
  });
  mockRun.mockResolvedValue(undefined);
  mockAll.mockResolvedValue([]);
  mockGet.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('walletTokenSessions repository', () => {
  it('inserts a session with the supplied fields', async () => {
    await recordTokenSession({
      jti: 'jti-1',
      wallet: 'GABC',
      issuedAt: 1000,
      expiresAt: 2000,
      userAgent: 'jest',
      ipHash: 'hash',
    });

    expect(mockRun).toHaveBeenCalledTimes(1);
    const [sql, params] = mockRun.mock.calls[0];
    expect(sql).toContain('INSERT INTO wallet_token_sessions');
    expect(params).toEqual(['jti-1', 'GABC', 1000, 2000, 'jest', 'hash']);
  });

  it('defaults optional userAgent/ipHash to null', async () => {
    await recordTokenSession({ jti: 'jti-2', wallet: 'GABC', issuedAt: 1, expiresAt: 2 });

    const [, params] = mockRun.mock.calls[0];
    expect(params).toEqual(['jti-2', 'GABC', 1, 2, null, null]);
  });

  it('marks a jti superseded using the current time', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const now = Math.floor(Date.now() / 1000);

    await markTokenSuperseded('jti-1');

    const [sql, params] = mockRun.mock.calls[0];
    expect(sql).toContain('SET superseded_at = ?');
    expect(params).toEqual([now, 'jti-1']);
  });

  it('revokeSessions is a no-op for an empty jti list', async () => {
    await revokeSessions('GABC', []);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('revokeSessions binds wallet and jtis with generated placeholders', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const now = Math.floor(Date.now() / 1000);

    await revokeSessions('GABC', ['a', 'b']);

    const [sql, params] = mockRun.mock.calls[0];
    expect(sql).toContain('jti IN (?,?)');
    expect(params).toEqual([now, 'GABC', 'a', 'b']);
  });

  it('getActiveSessions filters by expiry using the current time', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const now = Math.floor(Date.now() / 1000);
    mockAll.mockResolvedValue([
      {
        jti: 'jti-1',
        wallet: 'GABC',
        issued_at: 1,
        expires_at: now + 60,
        user_agent: null,
        ip_hash: null,
        superseded_at: null,
        revoked_at: null,
      },
    ]);

    const rows = await getActiveSessions('GABC');

    const [sql, params] = mockAll.mock.calls[0];
    expect(sql).toContain('expires_at > ?');
    expect(params).toEqual(['GABC', now]);
    expect(rows).toHaveLength(1);
    expect(rows[0].user_agent).toBeNull();
    expect(rows[0].ip_hash).toBeNull();
  });

  it('getActiveSessions excludes sessions that expire exactly at now', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const now = Math.floor(Date.now() / 1000);
    mockAll.mockResolvedValue([]);

    await getActiveSessions('GABC');

    const [, params] = mockAll.mock.calls[0];
    expect(params[1]).toBe(now);
  });

  it('setTokensValidAfter upserts the cutoff with updated_at', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const now = Math.floor(Date.now() / 1000);

    await setTokensValidAfter('GABC', 1234);

    const [sql, params] = mockRun.mock.calls[0];
    expect(sql).toContain('INSERT INTO wallet_token_validity');
    expect(params).toEqual(['GABC', 1234, now]);
  });

  it('getTokensValidAfter returns the stored cutoff or null', async () => {
    mockGet.mockResolvedValueOnce({ tokens_valid_after: 999 });
    await expect(getTokensValidAfter('GABC')).resolves.toBe(999);

    mockGet.mockResolvedValueOnce(undefined);
    await expect(getTokensValidAfter('GABC')).resolves.toBeNull();
  });
});
