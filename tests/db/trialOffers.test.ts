import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTestDb, type TestDb } from './helpers';
import {
  createTrialOffer,
  getTrialOfferById,
  getTrialOffersByScout,
  listActiveTrialOffers,
  claimTrialOffer,
  expireTrialOffer,
  revokeTrialOffer,
} from '../../src/db/repositories/trialOffers';

describe('trialOffers repository', () => {
  let db: TestDb;

  beforeEach(async () => {
    db = await createTestDb();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await db.close();
  });

  const baseOffer = {
    scoutWallet: 'scout-wallet-1',
    title: 'Trial offer',
    description: 'A trial offer',
    expiresAt: new Date(Date.now() + 60_000),
  };

  it('creates and looks up an offer by id', async () => {
    const created = await createTrialOffer(db, baseOffer);
    expect(created.id).toBeTruthy();

    const found = await getTrialOfferById(db, created.id);
    expect(found).toEqual(created);
  });

  it('looks up offers by scout wallet', async () => {
    await createTrialOffer(db, baseOffer);
    await createTrialOffer(db, { ...baseOffer, scoutWallet: 'scout-wallet-2' });

    const offers = await getTrialOffersByScout(db, 'scout-wallet-1');
    expect(offers).toHaveLength(1);
    expect(offers[0].scoutWallet).toBe('scout-wallet-1');
  });

  it('does not return offers for another wallet', async () => {
    await createTrialOffer(db, { ...baseOffer, scoutWallet: 'other-wallet' });

    const offers = await getTrialOffersByScout(db, 'scout-wallet-1');
    expect(offers).toHaveLength(0);
  });

  it('rejects duplicate offers for the same scout', async () => {
    await createTrialOffer(db, baseOffer);
    await expect(createTrialOffer(db, baseOffer)).rejects.toThrow();
  });

  it('lists active offers and excludes expired ones', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00Z'));

    await createTrialOffer(db, {
      ...baseOffer,
      expiresAt: new Date('2024-01-02T00:00:00Z'),
    });
    await createTrialOffer(db, {
      ...baseOffer,
      scoutWallet: 'scout-wallet-2',
      expiresAt: new Date('2023-12-31T00:00:00Z'),
    });

    const active = await listActiveTrialOffers(db);
    expect(active).toHaveLength(1);
    expect(active[0].scoutWallet).toBe('scout-wallet-1');
  });

  it('claims an offer and fails when redeeming twice', async () => {
    const created = await createTrialOffer(db, baseOffer);

    const claimed = await claimTrialOffer(db, created.id);
    expect(claimed.status).toBe('claimed');

    await expect(claimTrialOffer(db, created.id)).rejects.toThrow();
  });

  it('expires an offer', async () => {
    const created = await createTrialOffer(db, baseOffer);

    const expired = await expireTrialOffer(db, created.id);
    expect(expired.status).toBe('expired');
  });

  it('revokes an offer', async () => {
    const created = await createTrialOffer(db, baseOffer);

    const revoked = await revokeTrialOffer(db, created.id);
    expect(revoked.status).toBe('revoked');
  });
});
