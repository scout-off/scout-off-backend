/**
 * Shared per-table scout data inventory.
 *
 * Single source of truth describing every table/column that stores a scout
 * wallet address or scout-linked personal data. Both the erasure flow
 * (#2027) and the data export flow (#1497) consume this module so that the
 * two features can never drift apart.
 *
 * Each entry declares:
 *  - `table`            – physical table name
 *  - `walletColumns`    – columns that hold the scout wallet address (clear text)
 *  - `action`           – what erasure does with the rows:
 *                          'delete'        – rows are removed entirely
 *                          'pseudonymize'  – rows are kept but wallet columns are
 *                                            replaced with a salted hash
 *                          'retain'        – rows are kept (legal/financial/audit),
 *                                            PII columns are redacted
 *  - `pseudonymStrategy`– how the wallet is replaced when `action` is
 *                          'pseudonymize' or 'retain' (see `PseudonymStrategy`)
 *  - `piiColumns`       – additional columns holding personal data that must be
 *                          redacted when the row is retained
 *  - `notes`            – human readable rationale (mirrored in docs/data-privacy.md)
 */

export type ErasureAction = 'delete' | 'pseudonymize' | 'retain';

export type PseudonymStrategy =
  /** Replace the wallet with a salted hash (default: `sha256(salt + ':' + wallet)`). */
  | 'salted_hash'
  /** Replace the wallet with a salted hash prefixed with `anon_` for readability. */
  | 'salted_hash_prefixed'
  /** Replace the wallet with a fixed, non-reversible placeholder (no linkage possible). */
  | 'fixed_placeholder'
  /** No replacement needed (row is deleted or column is not PII). */
  | 'none';

export interface ScoutDataTable {
  table: string;
  walletColumns: string[];
  action: ErasureAction;
  pseudonymStrategy: PseudonymStrategy;
  piiColumns: string[];
  notes: string;
}

/**
 * The complete inventory. Order matters only for readability; consumers should
 * not rely on it for referential integrity (foreign keys are handled by the
 * erasure job itself).
 */
export const SCOUT_DATA_INVENTORY: readonly ScoutDataTable[] = [
  {
    table: 'scout_bookmarks',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: [],
    notes: 'Pure user preference data; deleted outright.',
  },
  {
    table: 'bookmark_folders',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['name'],
    notes: 'Folder names may contain personal data; deleted outright.',
  },
  {
    table: 'scout_player_notes',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['note_ciphertext', 'note_iv', 'note_auth_tag'],
    notes:
      'Encrypted notes are crypto-shredded: rows are deleted and any per-scout key material is rotated (see src/utils/fieldCipher.ts).',
  },
  {
    table: 'scout_saved_searches',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['query', 'label'],
    notes: 'Saved search criteria and labels are personal data; deleted outright.',
  },
  {
    table: 'saved_search_notifications',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['payload'],
    notes: 'Notification payloads may embed search criteria; deleted outright.',
  },
  {
    table: 'api_keys',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['key_hash', 'label', 'last_used_ip'],
    notes: 'API keys are revoked and removed; hashes are not retained.',
  },
  {
    table: 'webhook_subscriptions',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['url', 'secret', 'description'],
    notes: 'Webhook endpoints and signing secrets are personal data; deleted outright.',
  },
  {
    table: 'webhook_deliveries',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['request_body', 'response_body', 'target_url'],
    notes: 'Delivery logs contain payloads and target URLs; deleted outright.',
  },
  {
    table: 'webhook_dead_letters',
    walletColumns: ['scout_wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['payload', 'target_url', 'last_error'],
    notes: 'Dead-letter payloads contain personal data; deleted outright.',
  },
  {
    table: 'contact_unlocks',
    walletColumns: ['scout_wallet'],
    action: 'pseudonymize',
    pseudonymStrategy: 'salted_hash',
    piiColumns: [],
    notes:
      'Financial record: amounts and on-chain tx refs are retained for accounting; the wallet is replaced with a salted hash.',
  },
  {
    table: 'profile_views',
    walletColumns: ['viewer_wallet'],
    action: 'pseudonymize',
    pseudonymStrategy: 'salted_hash',
    piiColumns: ['viewer_ip', 'viewer_user_agent'],
    notes:
      'Analytics record: viewer wallet is replaced with a salted hash; IP and user agent are cleared.',
  },
  {
    table: 'wallet_token_sessions',
    walletColumns: ['wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['token_hash', 'ip', 'user_agent'],
    notes: 'Session records are deleted and all tokens are revoked via tokenBlocklist.',
  },
  {
    table: 'subscriptions',
    walletColumns: ['wallet'],
    action: 'pseudonymize',
    pseudonymStrategy: 'salted_hash',
    piiColumns: ['email', 'customer_ref'],
    notes:
      'Financial record: amounts and on-chain tx refs are retained; the wallet is replaced with a salted hash and contact fields are cleared.',
  },
  {
    table: 'idempotency_keys',
    walletColumns: ['wallet'],
    action: 'delete',
    pseudonymStrategy: 'none',
    piiColumns: ['request_hash'],
    notes: 'Idempotency records are transient; deleted outright.',
  },
  {
    table: 'audit_log',
    walletColumns: ['actor_wallet', 'target_wallet'],
    action: 'retain',
    pseudonymStrategy: 'salted_hash',
    piiColumns: ['actor_ip', 'user_agent', 'metadata'],
    notes:
      'Audit entries are retained for compliance; wallet columns are replaced with a salted hash and PII columns are redacted consistent with migration 030_audit_log_pii.',
  },
] as const;

/** Lookup by table name. */
const INVENTORY_BY_TABLE: ReadonlyMap<string, ScoutDataTable> = new Map(
  SCOUT_DATA_INVENTORY.map((entry) => [entry.table, entry]),
);

/**
 * Returns the inventory entry for a table, or `undefined` if the table is not
 * part of the scout data inventory.
 */
export function getScoutDataTable(table: string): ScoutDataTable | undefined {
  return INVENTORY_BY_TABLE.get(table);
}

/**
 * Returns the wallet column(s) for a table. Throws if the table is unknown so
 * that callers fail loudly instead of silently skipping data.
 */
export function resolveWalletColumns(table: string): string[] {
  const entry = INVENTORY_BY_TABLE.get(table);
  if (!entry) {
    throw new Error(`Unknown scout data table: ${table}`);
  }
  return [...entry.walletColumns];
}

/**
 * Returns the pseudonymization strategy for a table. Throws if the table is
 * unknown.
 */
export function resolvePseudonymStrategy(table: string): PseudonymStrategy {
  const entry = INVENTORY_BY_TABLE.get(table);
  if (!entry) {
    throw new Error(`Unknown scout data table: ${table}`);
  }
  return entry.pseudonymStrategy;
}

/**
 * Returns the erasure action for a table. Throws if the table is unknown.
 */
export function resolveErasureAction(table: string): ErasureAction {
  const entry = INVENTORY_BY_TABLE.get(table);
  if (!entry) {
    throw new Error(`Unknown scout data table: ${table}`);
  }
  return entry.action;
}

/**
 * Returns all tables grouped by erasure action. Useful for the erasure job
 * (delete first, then pseudonymize, then retain/redact) and for docs.
 */
export function getTablesByAction(): Record<ErasureAction, ScoutDataTable[]> {
  const grouped: Record<ErasureAction, ScoutDataTable[]> = {
    delete: [],
    pseudonymize: [],
    retain: [],
  };
  for (const entry of SCOUT_DATA_INVENTORY) {
    grouped[entry.action].push(entry);
  }
  return grouped;
}

/**
 * Returns every table that stores the scout wallet in clear text (i.e. every
 * table in the inventory). Used by the "no clear-text wallet remains" test.
 */
export function getAllWalletTables(): string[] {
  return SCOUT_DATA_INVENTORY.map((entry) => entry.table);
}

/**
 * Returns a flat list of `{ table, column }` pairs for every wallet column in
 * the inventory. Used by the post-erasure scan test.
 */
export function getAllWalletColumns(): Array<{ table: string; column: string }> {
  const result: Array<{ table: string; column: string }> = [];
  for (const entry of SCOUT_DATA_INVENTORY) {
    for (const column of entry.walletColumns) {
      result.push({ table: entry.table, column });
    }
  }
  return result;
}

/**
 * Fixed placeholder used by the `fixed_placeholder` strategy. It is not a
 * valid Stellar address and cannot be linked back to the original wallet.
 */
export const FIXED_PLACEHOLDER_WALLET = 'ANONYMIZED_SCOUT';

/**
 * Computes the pseudonymized value for a wallet according to the given
 * strategy.
 *
 * @param wallet   The original wallet address.
 * @param salt     A secret salt (per-deployment or per-erasure). Must be kept
 *                 secret; losing it makes hashes unlinkable, which is fine for
 *                 erasure but breaks export correlation.
 * @param strategy The strategy to apply.
 */
export function pseudonymizeWallet(
  wallet: string,
  salt: string,
  strategy: PseudonymStrategy,
): string {
  switch (strategy) {
    case 'none':
      return wallet;
    case 'fixed_placeholder':
      return FIXED_PLACEHOLDER_WALLET;
    case 'salted_hash':
      return saltedHash(wallet, salt);
    case 'salted_hash_prefixed':
      return `anon_${saltedHash(wallet, salt)}`;
    default: {
      // Exhaustiveness guard.
      const _never: never = strategy;
      throw new Error(`Unsupported pseudonym strategy: ${String(_never)}`);
    }
  }
}

/**
 * Deterministic salted hash used for pseudonymization. Uses Node's built-in
 * crypto so no extra dependency is required.
 */
function saltedHash(value: string, salt: string): string {
  // Lazy require keeps this module importable in environments where crypto is
  // polyfilled differently (e.g. some test runners).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require('crypto') as typeof import('crypto');
  return crypto.createHash('sha256').update(`${salt}:${value}`).digest('hex');
}

/**
 * Convenience helper: returns the columns that must be cleared/redacted when a
 * row is retained (audit_log) or pseudonymized (profile_views, subscriptions).
 */
export function resolvePiiColumns(table: string): string[] {
  const entry = INVENTORY_BY_TABLE.get(table);
  if (!entry) {
    throw new Error(`Unknown scout data table: ${table}`);
  }
  return [...entry.piiColumns];
}

export default SCOUT_DATA_INVENTORY;
