/**
 * Repository-level tests for the `contract_role_memberships` view (#1966).
 *
 * Rows are inserted directly into `events` with `{ role, account }` JSON
 * payloads so the view's ordering/tie-breaking logic is exercised without the
 * indexer. Driver-agnostic: runs under DB_DRIVER=sqlite and DB_DRIVER=postgres.
 */
import { listContractRoleMembers } from '../../src/db';
import { dbRun, insertEvent } from '../helpers/db';

const payload = (role: string, account: string) => JSON.stringify({ role, account });

async function clearEvents(): Promise<void> {
  await dbRun('DELETE FROM events');
}

describe('contract_role_memberships view (#1966)', () => {
  beforeEach(clearEvents);
  afterAll(clearEvents);

  it('exposes a granted role', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-1',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([
      { contract_id: 'contract-a', role: 'PAUSER', account: 'holder' },
    ]);
  });

  it('drops a membership after a later revoke', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-1',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_revoked',
      ledger: 101,
      tx_hash: 'revoke-1',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([]);
  });

  it('restores a membership on re-grant after revoke', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-1',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_revoked',
      ledger: 101,
      tx_hash: 'revoke-1',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_granted',
      ledger: 102,
      tx_hash: 'grant-2',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([
      { contract_id: 'contract-a', role: 'PAUSER', account: 'holder' },
    ]);
  });

  it('breaks ties on event_index within the same ledger and tx order', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'tx-1',
      tx_application_order: 0,
      event_index: 0,
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_revoked',
      ledger: 100,
      tx_hash: 'tx-1',
      tx_application_order: 0,
      event_index: 1,
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([]);
  });

  it('breaks ties on tx_application_order before event_index', async () => {
    await insertEvent({
      type: 'role_revoked',
      ledger: 100,
      tx_hash: 'tx-1',
      tx_application_order: 0,
      event_index: 5,
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'tx-2',
      tx_application_order: 1,
      event_index: 0,
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([
      { contract_id: 'contract-a', role: 'PAUSER', account: 'holder' },
    ]);
  });

  it('keeps memberships independent per contract', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-a',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-b',
      contract_id: 'contract-b',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_revoked',
      ledger: 101,
      tx_hash: 'revoke-a',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([
      { contract_id: 'contract-b', role: 'PAUSER', account: 'holder' },
    ]);
  });

  it('tracks multiple roles for the same account independently', async () => {
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-pauser',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });
    await insertEvent({
      type: 'role_granted',
      ledger: 100,
      tx_hash: 'grant-admin',
      contract_id: 'contract-a',
      payload: payload('ADMIN', 'holder'),
    });
    await insertEvent({
      type: 'role_revoked',
      ledger: 101,
      tx_hash: 'revoke-pauser',
      contract_id: 'contract-a',
      payload: payload('PAUSER', 'holder'),
    });

    expect(await listContractRoleMembers()).toEqual([
      { contract_id: 'contract-a', role: 'ADMIN', account: 'holder' },
    ]);
  });
});
