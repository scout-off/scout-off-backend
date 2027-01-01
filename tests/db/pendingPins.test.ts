import { getDriver } from '../../src/db/query';
import {
  insertPendingPin,
  getPendingPins,
  deletePendingPin,
  deletePendingPinByHash,
  isPendingPinByHash,
  incrementPendingPinAttempts,
  setPendingPinResolvedCid,
  getResolvedCidByHash,
  getStalePendingPins,
  updatePendingPinReconciliation,
  countStuckPendingPins,
} from '../../src/db/repositories/pendingPins';

describe('pendingPins repository', () => {
  beforeEach(async () => {
    await getDriver().run('DELETE FROM pending_pins');
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('inserts a pending pin and lists it', async () => {
    const ok = await insertPendingPin({
      payload: 'payload-1',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'hash-1',
    });
    expect(ok).toBe(true);

    const rows = await getPendingPins();
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toBe('payload-1');
    expect(rows[0].hash).toBe('hash-1');
  });

  it('returns false when inserting the same CID twice', async () => {
    const first = await insertPendingPin({
      payload: 'payload-1',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'dup-hash',
    });
    const second = await insertPendingPin({
      payload: 'payload-2',
      created_at: '2024-01-02T00:00:00.000Z',
      last_tried: '2024-01-02T00:00:00.000Z',
      hash: 'dup-hash',
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(await getPendingPins()).toHaveLength(1);
  });

  it('lists pending pins ordered by created_at ascending', async () => {
    await insertPendingPin({
      payload: 'b',
      created_at: '2024-01-02T00:00:00.000Z',
      last_tried: '2024-01-02T00:00:00.000Z',
      hash: 'h-b',
    });
    await insertPendingPin({
      payload: 'a',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-a',
    });
    const rows = await getPendingPins();
    expect(rows.map((r) => r.payload)).toEqual(['a', 'b']);
  });

  it('deletes a pending pin by id and by hash', async () => {
    await insertPendingPin({
      payload: 'p',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-del',
    });
    const [row] = await getPendingPins();
    await deletePendingPin(row.id);
    expect(await getPendingPins()).toHaveLength(0);

    await insertPendingPin({
      payload: 'p2',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-del2',
    });
    await deletePendingPinByHash('h-del2');
    expect(await getPendingPins()).toHaveLength(0);
  });

  it('checks whether a hash is pending', async () => {
    await insertPendingPin({
      payload: 'p',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-check',
    });
    expect(await isPendingPinByHash('h-check')).toBe(true);
    expect(await isPendingPinByHash('missing')).toBe(false);
  });

  it('increments attempts and updates last_tried', async () => {
    // Only the clock is faked: the Postgres driver needs real timers to answer.
    jest.useFakeTimers({
      now: new Date('2024-05-01T12:00:00.000Z'),
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
    });
    await insertPendingPin({
      payload: 'p',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-attempt',
    });
    const [row] = await getPendingPins();
    await incrementPendingPinAttempts(row.id);
    const [updated] = await getPendingPins();
    expect(updated.attempts).toBe(1);
    expect(updated.last_tried).toBe('2024-05-01T12:00:00.000Z');
  });

  it('sets and retrieves a resolved CID by hash', async () => {
    await insertPendingPin({
      payload: 'p',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-resolve',
    });
    expect(await getResolvedCidByHash('h-resolve')).toBeNull();
    await setPendingPinResolvedCid('h-resolve', 'bafy-cid');
    expect(await getResolvedCidByHash('h-resolve')).toBe('bafy-cid');
    expect(await isPendingPinByHash('h-resolve')).toBe(false);
  });

  it('selects stale pending pins with limit and time-based filtering', async () => {
    await insertPendingPin({
      payload: 'old',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-old',
    });
    await insertPendingPin({
      payload: 'new',
      created_at: '2024-06-01T00:00:00.000Z',
      last_tried: '2024-06-01T00:00:00.000Z',
      hash: 'h-new',
    });
    const stale = await getStalePendingPins('2024-03-01T00:00:00.000Z');
    expect(stale.map((r) => r.payload)).toEqual(['old']);
    const limited = await getStalePendingPins('2024-12-01T00:00:00.000Z', 1);
    expect(limited).toHaveLength(1);
  });

  it('updates reconciliation outcome and returns false for non-existent row', async () => {
    await insertPendingPin({
      payload: 'p',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-recon',
    });
    const [row] = await getPendingPins();
    const ok = await updatePendingPinReconciliation({
      id: row.id,
      status: 'expired',
      expiredReason: 'timeout',
      lastReconciledAt: '2024-02-01T00:00:00.000Z',
    });
    expect(ok).toBe(true);
    expect(await getPendingPins()).toHaveLength(0);

    const missing = await updatePendingPinReconciliation({
      id: 999999,
      status: 'resolved',
    });
    expect(missing).toBe(false);
  });

  it('counts stuck pending pins', async () => {
    await insertPendingPin({
      payload: 'old',
      created_at: '2024-01-01T00:00:00.000Z',
      last_tried: '2024-01-01T00:00:00.000Z',
      hash: 'h-stuck-1',
    });
    await insertPendingPin({
      payload: 'new',
      created_at: '2024-06-01T00:00:00.000Z',
      last_tried: '2024-06-01T00:00:00.000Z',
      hash: 'h-stuck-2',
    });
    expect(await countStuckPendingPins('2024-03-01T00:00:00.000Z')).toBe(1);
    expect(await countStuckPendingPins('2024-12-01T00:00:00.000Z')).toBe(2);
  });
});
