/**
 * Unit tests for read-replica routing (src/db/read-replica.ts). The PostgreSQL
 * driver is mocked, so no database is needed.
 */
import type { DbDriver } from '../../src/db/driver';

interface FakeDriver {
  url: string;
  get: jest.Mock;
  all: jest.Mock;
  value: jest.Mock;
  close: jest.Mock;
}

const mockDrivers: FakeDriver[] = [];
const mockProbe = jest.fn();
const mockCanReadReplica = jest.fn();

jest.mock('../../src/db/postgres-driver', () => ({
  PostgresDriver: jest.fn().mockImplementation((url: string) => {
    const driver = {
      url,
      get: jest.fn((sql: string) =>
        sql.includes('pg_is_in_recovery') ? mockProbe(url) : Promise.resolve({ from: url }),
      ),
      all: jest.fn().mockResolvedValue([{ from: url }]),
      value: jest.fn().mockResolvedValue(url),
      close: jest.fn().mockResolvedValue(undefined),
    };
    mockDrivers.push(driver);
    return driver;
  }),
}));

jest.mock('../../src/middleware/readYourWrites', () => ({
  canReadReplica: () => mockCanReadReplica(),
}));

import config from '../../src/config';
import {
  chooseReadDriver,
  getReplicaHealth,
  getReplicaMetrics,
  probeReplicas,
  redactReplicaLabel,
  startReadReplicas,
  stopReadReplicas,
} from '../../src/db/read-replica';

const A = 'postgres://user:secret@replica-a:5432/app?sslmode=require';
const B = 'postgres://user:secret@replica-b:5432/app';
const standby = (lagSeconds: number | null) =>
  Promise.resolve({ is_standby: true, lag_seconds: lagSeconds });

const primary = {
  all: jest.fn().mockResolvedValue([{ from: 'primary' }]),
  get: jest.fn(),
  value: jest.fn(),
  run: jest.fn().mockResolvedValue(undefined),
  exec: jest.fn().mockResolvedValue(undefined),
  lockForWrite: jest.fn().mockResolvedValue(undefined),
  transaction: jest.fn().mockResolvedValue('tx-result'),
  close: jest.fn(),
} as unknown as DbDriver;

const mutableConfig = config as unknown as Record<string, unknown>;
const original = { ...mutableConfig };

async function start(...urls: string[]): Promise<void> {
  mutableConfig.databaseReadUrls = urls;
  await startReadReplicas();
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockDrivers.length = 0;
  mockProbe.mockImplementation(() => standby(0.5));
  mockCanReadReplica.mockReturnValue(true);
  Object.assign(mutableConfig, {
    dbDriver: 'postgres',
    databaseReadUrls: [],
    databaseReplicaMaxLagSeconds: 5,
    databaseReplicaStalenessMs: 30_000,
    databaseReplicaProbeTimeoutMs: 1_000,
    databaseReplicaProbeIntervalMs: 10_000,
  });
});

afterEach(async () => {
  await stopReadReplicas();
  Object.assign(mutableConfig, original);
  jest.useRealTimers();
});

describe('routing', () => {
  it('uses the primary when no replicas are configured', async () => {
    await start();
    expect(mockDrivers).toHaveLength(0);
    expect(chooseReadDriver(primary)).toBe(primary);
    expect(getReplicaHealth()).toEqual({ configured: false, healthy: false, lagSeconds: null });
  });

  it('ignores replica URLs on SQLite', async () => {
    mutableConfig.dbDriver = 'sqlite';
    await start(A);
    expect(mockDrivers).toHaveLength(0);
  });

  it('spreads reads over the healthy replicas', async () => {
    await start(A, B);
    const seen = new Set<unknown>();
    for (let i = 0; i < 2; i++) seen.add(await chooseReadDriver(primary).value('SELECT 1'));
    expect(seen).toEqual(new Set([A, B]));
  });

  it('uses the primary when the request must read its own writes', async () => {
    await start(A);
    mockCanReadReplica.mockReturnValue(false);
    expect(chooseReadDriver(primary)).toBe(primary);
  });

  it('sends writes and transactions on a replica handle to the primary', async () => {
    await start(A);
    const handle = chooseReadDriver(primary);
    await handle.run('DELETE FROM t');
    await handle.exec('VACUUM');
    await handle.lockForWrite('key');
    await expect(handle.transaction(async () => 'unused')).resolves.toBe('tx-result');
    expect(primary.run).toHaveBeenCalledWith('DELETE FROM t', undefined);
    expect(primary.exec).toHaveBeenCalledWith('VACUUM');
    expect(primary.lockForWrite).toHaveBeenCalledWith('key');
  });
});

describe('health', () => {
  it.each([
    ['lags behind the threshold', () => standby(6)],
    ['reports no replay timestamp', () => standby(null)],
    ['is not a standby', () => Promise.resolve({ is_standby: false, lag_seconds: 0 })],
    ['cannot be reached', () => Promise.reject(new Error('ECONNREFUSED'))],
  ])('skips a replica that %s', async (_reason, probe) => {
    mockProbe.mockImplementation((url: string) => (url === A ? probe() : standby(1)));
    await start(A, B);
    await expect(chooseReadDriver(primary).value('SELECT 1')).resolves.toBe(B);
    await expect(chooseReadDriver(primary).value('SELECT 1')).resolves.toBe(B);
    expect(getReplicaHealth()).toEqual({ configured: true, healthy: true, lagSeconds: 1 });
  });

  it('marks a replica unhealthy when its probe hangs', async () => {
    mockProbe.mockImplementation(() => new Promise(() => {}));
    const started = start(A);
    await jest.advanceTimersByTimeAsync(1_000);
    await started;
    expect(chooseReadDriver(primary)).toBe(primary);
  });

  it('recovers after a later successful probe', async () => {
    mockProbe.mockImplementation(() => Promise.reject(new Error('down')));
    await start(A);
    expect(chooseReadDriver(primary)).toBe(primary);

    mockProbe.mockImplementation(() => standby(0));
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(chooseReadDriver(primary).value('SELECT 1')).resolves.toBe(A);
  });

  it('stops trusting a probe result once it is stale', async () => {
    mutableConfig.databaseReplicaProbeIntervalMs = 60_000;
    await start(A);
    jest.setSystemTime(Date.now() + 30_000);
    expect(chooseReadDriver(primary)).toBe(primary);
  });
});

describe('lifecycle and labels', () => {
  it('closes every replica and stops probing', async () => {
    await start(A, B);
    await stopReadReplicas();
    for (const driver of mockDrivers) expect(driver.close).toHaveBeenCalledTimes(1);
    mockProbe.mockClear();
    await jest.advanceTimersByTimeAsync(30_000);
    await probeReplicas();
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('never exposes credentials or query strings in metric labels', async () => {
    await start(A);
    expect(getReplicaMetrics()).toEqual([
      { label: 'replica-a:5432/app', healthy: true, lagSeconds: 0.5 },
    ]);
    expect(redactReplicaLabel('not a url')).toBe('invalid-url');
  });
});
