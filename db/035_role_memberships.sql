-- Materialized role memberships maintained by the indexer so memberships survive
-- event retention and can be rebuilt from canonical events at any time.
CREATE INDEX IF NOT EXISTS idx_events_roles ON events(type, contract_id, ledger);

CREATE TABLE IF NOT EXISTS contract_role_memberships (
  contract_id TEXT NOT NULL,
  role TEXT NOT NULL,
  account TEXT NOT NULL,
  granted_ledger INTEGER NOT NULL,
  granted_tx_application_order INTEGER NOT NULL,
  granted_event_index INTEGER NOT NULL,
  granted_event_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
  PRIMARY KEY (contract_id, role, account)
);

CREATE INDEX IF NOT EXISTS idx_contract_role_memberships_account
  ON contract_role_memberships(account);
CREATE INDEX IF NOT EXISTS idx_contract_role_memberships_contract
  ON contract_role_memberships(contract_id);

-- Backfill from canonical events. Mirrors the previous view semantics: the
-- latest role_granted / role_revoked event per (contract_id, role, account)
-- wins, and only rows whose latest event is a grant are memberships.
INSERT OR REPLACE INTO contract_role_memberships (
  contract_id, role, account,
  granted_ledger, granted_tx_application_order, granted_event_index, granted_event_id
)
SELECT contract_id, role, account, ledger, tx_application_order, event_index, id
FROM (
  SELECT id, contract_id, type, ledger, tx_application_order, event_index,
         json_extract(payload, '$.role') AS role,
         json_extract(payload, '$.account') AS account,
         ROW_NUMBER() OVER (
           PARTITION BY contract_id, json_extract(payload, '$.role'), json_extract(payload, '$.account')
           ORDER BY ledger DESC, tx_application_order DESC, event_index DESC, id DESC
         ) AS ordinal
  FROM events WHERE type IN ('role_granted', 'role_revoked')
) ranked
WHERE ordinal = 1 AND type = 'role_granted'
  AND role IS NOT NULL AND account IS NOT NULL;

-- Drop the query-time view now that the table is authoritative.
DROP VIEW IF EXISTS contract_role_memberships;