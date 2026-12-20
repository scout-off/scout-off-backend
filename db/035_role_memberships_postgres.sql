CREATE INDEX IF NOT EXISTS idx_events_roles ON events(type, contract_id, ledger);

-- Materialize contract_role_memberships as a maintained table instead of a
-- view over `events`. The view derived role memberships at query time, so
-- retention deleting old `role_granted` events silently dropped memberships.
-- The table is maintained by the indexer (see src/roleMemberships.ts) and can
-- be rebuilt from the full event history via the rebuild path.
DROP VIEW IF EXISTS contract_role_memberships;

CREATE TABLE IF NOT EXISTS contract_role_memberships (
  contract_id TEXT NOT NULL,
  role TEXT NOT NULL,
  account TEXT NOT NULL,
  granted_ledger INTEGER NOT NULL,
  granted_tx_application_order INTEGER NOT NULL,
  granted_event_index INTEGER NOT NULL,
  granted_event_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (contract_id, role, account)
);

CREATE INDEX IF NOT EXISTS idx_contract_role_memberships_contract
  ON contract_role_memberships(contract_id);
CREATE INDEX IF NOT EXISTS idx_contract_role_memberships_account
  ON contract_role_memberships(account);

-- Backfill from existing event history so enabling the table on an existing
-- database preserves current memberships. Mirrors the previous view's
-- ordering: latest event per (contract_id, role, account) wins, and the
-- membership exists only if that latest event is a grant.
INSERT INTO contract_role_memberships (
  contract_id,
  role,
  account,
  granted_ledger,
  granted_tx_application_order,
  granted_event_index,
  granted_event_id
)
SELECT contract_id, role, account, ledger, tx_application_order, event_index, id
FROM (
  SELECT contract_id,
         payload::jsonb ->> 'role' AS role,
         payload::jsonb ->> 'account' AS account,
         ledger,
         tx_application_order,
         event_index,
         id,
         type,
         ROW_NUMBER() OVER (
           PARTITION BY contract_id, payload::jsonb ->> 'role', payload::jsonb ->> 'account'
           ORDER BY ledger DESC, tx_application_order DESC, event_index DESC, id DESC
         ) AS ordinal
  FROM events
  WHERE type IN ('role_granted', 'role_revoked')
) ranked
WHERE ordinal = 1 AND type = 'role_granted'
ON CONFLICT (contract_id, role, account) DO NOTHING;