import type { Request } from 'express';
import { requireAccount, MissingAuthenticatedAccountError } from '../../src/utils/requireAccount';
import logger from '../../src/utils/logger';

jest.mock('../../src/utils/logger', () => {
  const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn() };
  return { __esModule: true, default: logger, logger };
});

const mockedLogger = logger as unknown as {
  warn: jest.Mock;
  error: jest.Mock;
  info: jest.Mock;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('requireAccount', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['number', 12345],
    ['object', { id: 'abc' }],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['unknown', 'unknown'],
    ['Unknown with spaces', ' Unknown '],
  ])('throws MissingAuthenticatedAccountError for %s', (_label, account) => {
    expect(() => requireAccount({ account } as unknown as Request)).toThrow(
      MissingAuthenticatedAccountError,
    );
  });

  it('throws an error with status 401 and code UNAUTHORIZED', () => {
    let caught: unknown;
    try {
      requireAccount({ account: 'unknown' } as unknown as Request);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MissingAuthenticatedAccountError);
    expect(caught).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('logs on failure', () => {
    expect(() => requireAccount({ account: '' } as unknown as Request)).toThrow(
      MissingAuthenticatedAccountError,
    );
    const called =
      mockedLogger.warn.mock.calls.length > 0 ||
      mockedLogger.error.mock.calls.length > 0 ||
      mockedLogger.info.mock.calls.length > 0;
    expect(called).toBe(true);
  });

  it('returns the trimmed account for a valid G-address with surrounding spaces', () => {
    const wallet = 'G' + 'B'.repeat(55);
    expect(requireAccount({ account: `  ${wallet}  ` } as unknown as Request)).toBe(wallet);
  });
});
