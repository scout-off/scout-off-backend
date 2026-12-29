import { getDb } from '../../src/db';
import {
  cancelTrialOffer,
  countTrialOffersByPlayer,
  getTrialOfferById,
  insertTrialOffer,
  respondToTrialOffer,
} from '../../src/db/repositories/trialOffers';

const offer = {
  offer_id: 'offer-1',
  scout_wallet: 'GSCOUT1',
  player_id: 'player-1',
  details_uri: 'ipfs://offer',
  created_at: 1_700_000_000,
};

describe('trialOffers repository', () => {
  beforeEach(() => {
    getDb().prepare('DELETE FROM trial_offers').run();
  });

  it('creates and looks up an offer by id', async () => {
    await insertTrialOffer(offer);
    expect(await getTrialOfferById('offer-1')).toMatchObject({ ...offer, status: 'pending' });
    expect(await getTrialOfferById('missing')).toBeNull();
  });

  it('ignores a duplicate offer id', async () => {
    await insertTrialOffer(offer);
    await insertTrialOffer({ ...offer, details_uri: 'ipfs://other' });
    expect(await countTrialOffersByPlayer('player-1')).toBe(1);
    expect((await getTrialOfferById('offer-1'))?.details_uri).toBe('ipfs://offer');
  });

  it('records a rejection with its reason', async () => {
    await insertTrialOffer(offer);
    await respondToTrialOffer({
      offer_id: 'offer-1',
      status: 'rejected',
      reject_reason: 'injured',
      responded_at: 1_700_000_100,
    });
    expect(await getTrialOfferById('offer-1')).toMatchObject({
      status: 'rejected',
      reject_reason: 'injured',
      responded_at: 1_700_000_100,
    });
  });

  it('lets only the owning scout cancel, and only while pending', async () => {
    await insertTrialOffer(offer);
    expect(await cancelTrialOffer('offer-1', 'GSCOUT2')).toBe(false);
    expect(await cancelTrialOffer('offer-1', 'GSCOUT1')).toBe(true);
    expect(await cancelTrialOffer('offer-1', 'GSCOUT1')).toBe(false);
  });
});
