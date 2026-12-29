/**
 * Correlation bridge tests (#1113).
 */

import { resetTables } from '../helpers/db';
import {
  recordTxCorrelation,
  lookupTxCorrelation,
  withRestoredCorrelation,
} from '../../src/services/txCorrelation';
import { Account, Contract, Keypair } from '@stellar/stellar-sdk';
import { createTxBuilder } from '../../src/services/stellarCore';
import { getCorrelationId, requestContext } from '../../src/utils/requestContext';

describe('txCorrelation', () => {
  beforeEach(async () => {
    await resetTables(['tx_correlations']);
  });

  it('builds contract calls without a memo inside a request context', () => {
    const source = new Account(Keypair.random().publicKey(), '0');
    const contract = new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');
    // Soroban rejects any memo, so build() throws if one is attached.
    const tx = requestContext.run({ correlationId: 'corr-memo' }, () =>
      createTxBuilder(source).addOperation(contract.call('ping')).setTimeout(30).build(),
    );
    expect(tx.memo.type).toBe('none');
  });

  it('records and looks up correlation by tx hash', async () => {
    await requestContext.run({ correlationId: 'corr-origin-1' }, async () => {
      await recordTxCorrelation('txhash-aaa');
    });
    expect(await lookupTxCorrelation('txhash-aaa')).toBe('corr-origin-1');
    expect(await lookupTxCorrelation('missing')).toBeUndefined();
  });

  it('re-establishes ALS context for downstream work', async () => {
    await recordTxCorrelation('txhash-bbb', 'corr-restored');
    let seen: string | undefined;
    await withRestoredCorrelation('txhash-bbb', 'test.span', async () => {
      seen = getCorrelationId();
    });
    expect(seen).toBe('corr-restored');
  });

  it('degrades gracefully when correlation is absent', async () => {
    let seen: string | undefined = 'sentinel';
    await withRestoredCorrelation('never-recorded', 'test.span', async (cid) => {
      seen = cid;
      expect(getCorrelationId()).toBeUndefined();
    });
    expect(seen).toBeUndefined();
  });
});
