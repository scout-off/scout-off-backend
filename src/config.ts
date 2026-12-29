import dotenv from 'dotenv';
import path from 'path';
import net from 'net';
import { parseRetentionPolicies } from './retentionPolicy';
import { parseKeyring } from './utils/keyring';
import envConstants from './config/env-constants.json';
import { apiDocsConfig } from './config.apiDocs';
import { readSecret } from './secrets/provider';

// Bootstrap logger: src/config.ts is evaluated before src/utils/logger.ts can
// be imported (the logger itself imports this module), so startup messages go
// straight to the console. (A buffered variant from #1855 was never flushed by
// the logger, which silently dropped startup security warnings.)
type BootstrapLevel = 'info' | 'warn';

function bootstrapLog(level: BootstrapLevel, message: string): void {
  if (level === 'warn') console.warn(message);
  else console.info(message);
}

// In production and staging, configuration must come only from the
// orchestrator (ConfigMap/Secrets). A stray .env baked into an image or
// mounted volume would otherwise silently fill in unset values, possibly with
// development secrets. Set DOTENV_ENABLED=true to opt back in explicitly.
const dotenvEnv = process.env.NODE_ENV ?? 'development';
if (
  (dotenvEnv !== 'production' && dotenvEnv !== 'staging') ||
  process.env.DOTENV_ENABLED === 'true'
) {
  const result = dotenv.config();
  if (!result.error) bootstrapLog('info', '[config] loaded .env file');
} else {
  bootstrapLog(
    'info',
    `[config] skipping .env file (NODE_ENV=${dotenvEnv}; set DOTENV_ENABLED=true to load it)`,
  );
}

// Secrets are read through the pluggable secrets provider (env by default,
// mounted files with SECRETS_PROVIDER=file) so rotated values are picked up
// without a restart. readSecret() does not emit a per-read audit event.
function required(name: string): string {
  const value = readSecret(name);
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

interface NumericEnvOptions {
  min?: number;
  max?: number;
  integer?: boolean;
}

/**
 * Parse a numeric environment variable, throwing a clear startup error if
 * the value is not a valid number or falls outside the declared range.
 *
 * When the variable is unset (undefined), `defaultValue` is returned
 * without validation — defaults are always assumed to be in-range.
 *
 * @param name         Environment variable name (for error messages)
 * @param raw          The raw string value from process.env[name]
 * @param defaultValue Fallback when raw is undefined
 * @param options      Optional min/max range and integer flag
 */
function parseNumericEnv(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  options: NumericEnvOptions = {},
): number {
  if (raw === undefined) return defaultValue;

  const { min, max, integer = true } = options;
  const value = integer ? parseInt(raw, 10) : parseFloat(raw);

  if (Number.isNaN(value)) {
    const typeLabel = integer ? 'integer' : 'number';
    throw new Error(
      `Invalid ${name}: "${raw}" is not a valid ${typeLabel}. ` +
        `Set ${name} to a valid numeric value or remove it to use the default (${defaultValue}).`,
    );
  }

  if (min !== undefined && value < min) {
    throw new Error(`Invalid ${name}: ${value} is below the minimum allowed value of ${min}.`);
  }

  if (max !== undefined && value > max) {
    throw new Error(`Invalid ${name}: ${value} exceeds the maximum allowed value of ${max}.`);
  }

  return value;
}

/**
 * Parse a comma-separated list of IPv4 addresses and/or CIDR ranges from an
 * environment variable, validating every entry at startup.
 *
 * - Unset or whitespace-only → `defaultValue` (so the feature is opt-in).
 * - Each entry is trimmed; empty entries are ignored.
 * - Any entry that is not a valid IPv4 address or IPv4 CIDR range throws a
 *   clear startup error naming the variable and the offending entry, so a
 *   malformed value cannot silently lock admins out or let everyone in.
 *
 * @param name         Environment variable name (for error messages)
 * @param raw          The raw string value from process.env[name]
 * @param defaultValue Fallback (usually `[]`) when raw is unset/empty
 */
function parseIpAllowlist(name: string, raw: string | undefined, defaultValue: string[]): string[] {
  if (raw === undefined || raw.trim() === '') return defaultValue;

  const entries: string[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (entry === '') continue;
    if (!isValidIpOrCidr(entry)) {
      throw new Error(
        `Invalid ${name}: "${entry}" is not a valid IPv4 address or CIDR range. ` +
          `Remove it or correct it to a valid IPv4/CIDR value.`,
      );
    }
    entries.push(entry);
  }
  return entries;
}

/** Whether `entry` is a valid IPv4 address or an IPv4 CIDR range (e.g. "10.0.0.0/8"). */
function isValidIpOrCidr(entry: string): boolean {
  if (entry.includes('/')) {
    const [network, prefixStr] = entry.split('/');
    if (net.isIP(network) !== 4) return false;
    const prefix = parseInt(prefixStr, 10);
    if (Number.isNaN(prefix) || prefix < 0 || prefix > 32) return false;
    return true;
  }
  return net.isIP(entry) === 4;
}
/** Parse boolean config at startup, rejecting ambiguous or mistyped values. */
function parseBooleanEnv(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const value = raw.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes') return true;
  if (value === 'false' || value === '0' || value === 'no') return false;
  throw new Error(`Invalid ${name}: "${raw}". Must be true or false (also accepts 1/0 or yes/no).`);
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type NodeEnv = 'development' | 'test' | 'staging' | 'production';

/**
 * Valid NODE_ENV values, shared with `scripts/validate-env.js` via
 * `src/config/env-constants.json` so the runtime pre-flight check and this
 * module can never disagree (#1541).
 */
export const VALID_ENVS: ReadonlySet<string> = new Set(envConstants.nodeEnvs);

const rawNodeEnv = process.env.NODE_ENV ?? 'development';
if (!VALID_ENVS.has(rawNodeEnv)) {
  throw new Error(
    `Invalid NODE_ENV: "${rawNodeEnv}". Must be one of: ${[...VALID_ENVS].join(', ')}`,
  );
}
const nodeEnv = rawNodeEnv as NodeEnv;

// Fail fast on a malformed API_DOCS_HIDE_ADMIN; config.apiDocs itself is lenient.
parseBooleanEnv('API_DOCS_HIDE_ADMIN', process.env.API_DOCS_HIDE_ADMIN, false);
// config.metrics.legacyMs is read live; still reject a malformed value at startup.
parseBooleanEnv('METRICS_LEGACY_MS', process.env.METRICS_LEGACY_MS, true);
parseNumericEnv('MILESTONE_LOADER_CONCURRENCY', process.env.MILESTONE_LOADER_CONCURRENCY, 8, {
  min: 1,
  integer: true,
});

function isLikelyPlaceholderSecret(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  if (!normalized) return true;

  const obviousPlaceholders = [
    'changeme',
    'change-me',
    'change_me',
    'example',
    'example-secret',
    'example_secret',
    'jwt-secret',
    'jwt_secret',
    'replace-me',
    'replace_me',
    'secret',
    'mysecret',
    'my-secret',
    'test-secret',
    'development-secret',
  ];

  if ((obviousPlaceholders as string[]).includes(normalized)) return true;

  // Decorated placeholder forms: optional prefix/suffix around a known stem,
  // with only trivial decoration (separators, digits). Long real secrets that
  // merely contain e.g. "secret" as a substring must NOT match.
  const decoratedPlaceholder =
    /^(change[-_]?me|replace[-_]?me|example([-_]secret)?|(my|test|development)?[-_]?secret|jwt[-_]?secret)[-_0-9]*$/;
  return decoratedPlaceholder.test(normalized);
}

function validateSecretStrength(name: string, value: string): void {
  const trimmed = value.trim();
  const byteLength = new TextEncoder().encode(trimmed).length;

  if (isLikelyPlaceholderSecret(trimmed)) {
    if (nodeEnv === 'production' || nodeEnv === 'staging') {
      throw new Error(
        `${name} looks like a placeholder or default secret; set a unique value with at least 32 bytes.`,
      );
    }
    if (nodeEnv === 'development') {
      bootstrapLog(
        'warn',
        `[config] WARNING: ${name} looks like a placeholder or default secret; set a unique value with at least 32 bytes.`,
      );
    }
    return;
  }

  if (nodeEnv === 'production' || nodeEnv === 'staging') {
    if (byteLength < 32) {
      throw new Error(
        `${name} must be at least 32 bytes long in ${nodeEnv} (for example, 64 hex chars or 43+ base64 chars).`,
      );
    }
    return;
  }

  if (nodeEnv === 'development' && byteLength < 32) {
    bootstrapLog(
      'warn',
      `[config] WARNING: ${name} is shorter than 32 bytes in development; this is allowed for local testing but not recommended for production.`,
    );
  }
}

// Validate ADMIN_WALLET based on environment:
// - production: throw immediately so the process never starts without it
// - staging: emit a console warning (process continues)
const adminWalletValue = process.env.ADMIN_WALLET ?? '';
if (!adminWalletValue) {
  if (nodeEnv === 'production') {
    throw new Error(
      'ADMIN_WALLET is required in production but is not set. Set the ADMIN_WALLET environment variable to the platform admin Stellar address.',
    );
  }
  if (nodeEnv === 'staging') {
    bootstrapLog(
      'warn',
      '[config] WARNING: ADMIN_WALLET is not set in staging. Admin-seeding will be disabled. Set ADMIN_WALLET to suppress this warning.',
    );
  }
}

// Validate SEP10_SERVER_SECRET.
// This is the signing keypair secret for SEP-10 challenge transactions.  It
// must be the same across every backend instance so that a challenge built by
// instance A can be verified by instance B.  In production the process refuses
// to start without it.  In staging a warning is emitted.  In development/test
// the absence is silently tolerated — a fallback is generated at the service
// layer so tests can run without extra config.
/** Bare DNS hostname (no scheme, port, path or trailing dot) — used for SEP-10 client_domain. */
export const SEP10_CLIENT_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

const sep10ServerSecretValue = readSecret('SEP10_SERVER_SECRET') ?? '';
if (!sep10ServerSecretValue) {
  if (nodeEnv === 'production') {
    throw new Error(
      'SEP10_SERVER_SECRET is required in production but is not set. ' +
        'Generate a Stellar keypair secret with `stellar keys generate` and set this variable. ' +
        'All backend instances must share the same value for challenge verification to work ' +
        'across a horizontally-scaled deployment; otherwise each process generates its own ' +
        'ephemeral keypair, causing cross-instance SEP-10 verification failures under load balancing.',
    );
  }
  if (nodeEnv === 'staging') {
    bootstrapLog(
      'warn',
      '[config] WARNING: SEP10_SERVER_SECRET is not set in staging. ' +
        'Each process will generate an ephemeral keypair, causing cross-instance ' +
        'SEP-10 verification failures under load balancing. ' +
        'Set SEP10_SERVER_SECRET to suppress this warning.',
    );
  }
}

// Validate API_KEY_LOOKUP_SECRET.
// This is the server-side pepper used to derive the indexed, deterministic
// lookup value stored in api_keys.lookup_hash (#1033).  It must be identical
// on every backend instance, otherwise a key issued by instance A cannot be
// located by instance B.  It is a *lookup* secret only — possession of a raw
// API key is still proven against the salted key_hash — but it must never be
// rotated casually: doing so orphans the stored lookup values (see
// docs/auth.md).  Production refuses to start without it; staging warns;
// development/test falls back to a fixed, insecure value at the derivation
// layer so the test suite runs without extra config.
const apiKeyLookupSecretValue = readSecret('API_KEY_LOOKUP_SECRET') ?? '';
if (!apiKeyLookupSecretValue) {
  if (nodeEnv === 'production') {
    throw new Error(
      'API_KEY_LOOKUP_SECRET is required in production but is not set. ' +
        'Generate one with `openssl rand -hex 32` and set this variable. ' +
        'All backend instances must share the same value, otherwise X-API-Key ' +
        'authentication will fail behind a load balancer. ' +
        'See docs/auth.md for rotation guidance.',
    );
  }
  if (nodeEnv === 'staging') {
    console.warn(
      '[config] WARNING: API_KEY_LOOKUP_SECRET is not set in staging. ' +
        'A fixed, insecure development-only pepper will be used to derive ' +
        'api_keys.lookup_hash. Set API_KEY_LOOKUP_SECRET to suppress this warning.',
    );
  }
}

// Validate NOTES_ENCRYPTION_KEY (#1328). Scout private notes are encrypted at
// rest with this symmetric key; production refuses to start without it.
const notesEncryptionKeyValue = process.env.NOTES_ENCRYPTION_KEY ?? '';
// A keyring (#1513) replaces the single key; parseKeyring throws a clear error
// when the active key id is missing from it or an entry is malformed.
parseKeyring(
  process.env.NOTES_ENCRYPTION_KEYS ?? '',
  process.env.NOTES_ENCRYPTION_ACTIVE_KEY_ID ?? '',
  'NOTES_ENCRYPTION_KEYS',
  'NOTES_ENCRYPTION_ACTIVE_KEY_ID',
);
parseKeyring(
  process.env.WEBHOOK_SECRET_ENCRYPTION_KEYS ?? '',
  process.env.WEBHOOK_SECRET_ENCRYPTION_ACTIVE_KEY_ID ?? '',
  'WEBHOOK_SECRET_ENCRYPTION_KEYS',
  'WEBHOOK_SECRET_ENCRYPTION_ACTIVE_KEY_ID',
);
if (!notesEncryptionKeyValue && !(process.env.NOTES_ENCRYPTION_KEYS ?? '').trim()) {
  if (nodeEnv === 'production') {
    throw new Error(
      'NOTES_ENCRYPTION_KEY is required in production but is not set. ' +
        'Generate one with `openssl rand -hex 32` and set this variable. ' +
        'See docs/secrets-rotation.md for rotation guidance.',
    );
  }
}

// Validate PINATA_GATEWAY when set — it must be a valid HTTPS URL. An invalid
// gateway would otherwise only surface as a runtime failure when resolving
// IPFS content, with no clear indication of the misconfiguration.
const pinataGatewayValue = process.env.PINATA_GATEWAY ?? '';
if (pinataGatewayValue) {
  let pinataGatewayIsHttps = false;
  try {
    pinataGatewayIsHttps = new URL(pinataGatewayValue).protocol === 'https:';
  } catch {
    pinataGatewayIsHttps = false;
  }
  if (!pinataGatewayIsHttps) {
    throw new Error(`Invalid PINATA_GATEWAY: "${pinataGatewayValue}". Must be a valid HTTPS URL.`);
  }
}

const ENV_LOG_LEVEL: Record<NodeEnv, LogLevel> = {
  development: 'debug',
  test: 'warn',
  staging: 'info',
  production: 'warn',
};

const DEFAULT_CORS_ORIGINS: Record<NodeEnv, string[]> = {
  development: ['*'],
  test: ['*'],
  staging: ['https://staging.scoutoff.io'],
  production: ['https://app.scoutoff.io', 'https://scoutoff.io'],
};

const rawCorsOrigins = process.env.CORS_ALLOWED_ORIGINS ?? process.env.ALLOWED_ORIGINS;
const corsAllowedOrigins =
  rawCorsOrigins !== undefined && rawCorsOrigins.trim() !== ''
    ? rawCorsOrigins
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : DEFAULT_CORS_ORIGINS[nodeEnv];

/**
 * Compile a wildcard CORS pattern entry (e.g. `https://*.scoutoff.app`) into
 * an anchored regular expression that:
 *   - matches the exact scheme (https:// only)
 *   - matches exactly one subdomain label (letters, digits, hyphens) by default
 *   - matches the exact host suffix and any optional port
 *   - rejects look-alike and suffix-attack origins
 *
 * Returns null and logs a startup warning for unsafe or malformed patterns.
 */
function compileCorsPattern(pattern: string): RegExp | null {
  // Only `https://` wildcard patterns are supported. Plain `*` is handled
  // separately in app.ts (dev/test only).
  const match = pattern.match(/^(https?:\/\/)\*\.(.+)$/);
  if (!match) {
    console.warn(
      `[cors] WARNING: "${pattern}" is not a supported wildcard pattern and will be ignored. ` +
        'Use "https://*.yourdomain.com" format.',
    );
    return null;
  }

  const [, scheme, suffix] = match;

  // Only https:// patterns are safe to use with credentials
  if (scheme !== 'https://') {
    console.warn(
      `[cors] WARNING: Wildcard CORS pattern "${pattern}" uses an insecure scheme. ` +
        'Only https:// is allowed for wildcard patterns.',
    );
    return null;
  }

  // The suffix must contain at least two labels (e.g. "scoutoff.app", not "*.app")
  // to prevent overly broad patterns that could match unrelated domains.
  // Strip optional port suffix before counting labels.
  const hostPart = suffix.split(':')[0];
  const labels = hostPart.split('.').filter(Boolean);
  if (labels.length < 2) {
    console.warn(
      `[cors] WARNING: Wildcard CORS pattern "${pattern}" is too broad (fewer than 2 ` +
        'literal labels after the wildcard). Pattern rejected.',
    );
    return null;
  }

  // Escape the suffix for use in a regex: dots → \., rest is literal.
  const escapedSuffix = suffix.replace(/\./g, '\\.').replace(/:/g, ':');

  // Single-label wildcard: [a-z0-9-]+ (one subdomain label, no dots).
  // This prevents multi-level wildcard matches (e.g. evil.pr-1.scoutoff.app)
  // unless the pattern uses **.
  const subdomainPattern = '[a-z0-9-]+';

  return new RegExp(`^https://${subdomainPattern}\\.${escapedSuffix}$`, 'i');
}

/**
 * Pre-compiled set of wildcard origin patterns parsed from CORS_ALLOWED_ORIGINS.
 * Patterns are compiled once at startup and reused for every request.
 */
const corsWildcardPatterns: RegExp[] = corsAllowedOrigins
  .filter((o) => o.includes('*') && o !== '*')
  .map(compileCorsPattern)
  .filter((r): r is RegExp => r !== null);

// Warn if production/staging uses '*' (global wildcard) — this disables credentials
if ((nodeEnv === 'production' || nodeEnv === 'staging') && corsAllowedOrigins.includes('*')) {
  console.error(
    '[cors] ERROR: CORS_ALLOWED_ORIGINS includes "*" in production/staging. ' +
      'This disables credentials and is a security risk. Use explicit origins.',
  );
}

// Validate NETWORK and derive networkPassphrase with defaults per network type.
// Acceptable network values: 'testnet', 'mainnet', 'futurenet', 'standalone'.
// Default passphrases follow Stellar's convention for each network type.
export const VALID_NETWORKS: ReadonlySet<string> = new Set(envConstants.networks);

const rawNetwork = process.env.NETWORK ?? 'testnet';
if (!VALID_NETWORKS.has(rawNetwork)) {
  throw new Error(
    `Invalid NETWORK: "${rawNetwork}". Must be one of: ${[...VALID_NETWORKS].join(', ')}. ` +
      `Set NETWORK to a valid value or remove it to use the default (testnet).`,
  );
}
const network = rawNetwork as 'testnet' | 'mainnet' | 'futurenet' | 'standalone';

// Default passphrases per network type
const DEFAULT_PASSPHRASES: Record<string, string> = {
  testnet: 'Test SDF Network ; September 2015',
  mainnet: 'Public Global Stellar Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
  standalone: 'Standalone Network ; February 2017',
};

const rawNetworkPassphrase = process.env.NETWORK_PASSPHRASE;
const networkPassphrase = rawNetworkPassphrase ?? DEFAULT_PASSPHRASES[network];

// Log the effective network and passphrase on startup for visibility
console.log(
  `[config] Network: ${network}`,
  rawNetworkPassphrase ? '' : '(default)',
  `Passphrase: "${networkPassphrase}"`,
  rawNetworkPassphrase ? '' : '(default)',
);

// Validate NETWORK_PASSPHRASE is present (though we have defaults, explicit override should be set)
if (!rawNetworkPassphrase && network === 'standalone') {
  // For standalone, always require explicit passphrase to avoid misconfiguration
  throw new Error(
    'NETWORK_PASSPHRASE must be set when NETWORK=standalone. ' +
      'For the local Soroban sandbox, set: NETWORK_PASSPHRASE="Standalone Network ; February 2017"',
  );
}

// Guard: production with NETWORK != mainnet emits a warning
// This helps catch accidental testnet/futurenet usage in production
if (nodeEnv === 'production' && network !== 'mainnet') {
  console.warn(
    `[config] WARNING: Production deployment using ${network}. ` +
      `This is not recommended for production. Set NETWORK=mainnet to suppress this warning.`,
  );
}

// Secrets exposed as live getters are validated once here, at startup.
validateSecretStrength('JWT_SECRET', required('JWT_SECRET'));
{
  const previous = readSecret('JWT_SECRET_PREVIOUS');
  if (previous) validateSecretStrength('JWT_SECRET_PREVIOUS', previous);
}
if (!readSecret('PLATFORM_SECRET_KEY') && nodeEnv !== 'test') {
  throw new Error('PLATFORM_SECRET_KEY is required in non-test environments');
}

// Live (getter-backed) config values can still be assigned at runtime, e.g. by
// tests or an admin toggle; an assigned value takes precedence over the source.
const configOverrides: Record<string, unknown> = {};

const config = {
  nodeEnv,
  port: parseNumericEnv('PORT', process.env.PORT, 4000, { min: 0, max: 65535, integer: true }),
  network,
  networkPassphrase,
  horizonUrl:
    process.env.HORIZON_URL ??
    (network === 'mainnet' ? 'https://horizon.stellar.org' : 'https://horizon-testnet.stellar.org'),
  sorobanRpcUrl:
    process.env.SOROBAN_RPC_URL ??
    (network === 'mainnet'
      ? 'https://sorobanrpc.stellar.org'
      : 'https://soroban-testnet.stellar.org'),
  /**
   * Legacy single-contract ID — kept for backward compatibility with any code
   * that has not yet been migrated to the per-contract IDs below.
   * Points to the register contract by default when CONTRACT_ID is set.
   * New code should use the specific per-contract IDs instead.
   */
  contractId: process.env.CONTRACT_ID ?? '',

  // ── Per-contract IDs (multi-contract architecture) ──────────────────────────
  // Each Soroban crate is deployed as its own contract with its own address.
  // The backend must route each call to the correct contract.
  //
  // Fallback chain for each: specific env var → CONTRACT_ID (legacy monolith) → ''
  // This means single-contract deployments that set only CONTRACT_ID continue to
  // work; multi-contract deployments set each ID independently.

  /** Address of the deployed `register` Soroban contract. */
  registerContractId: process.env.REGISTER_CONTRACT_ID ?? process.env.CONTRACT_ID ?? '',

  /** Address of the deployed `progress` Soroban contract. */
  progressContractId: process.env.PROGRESS_CONTRACT_ID ?? process.env.CONTRACT_ID ?? '',

  /** Address of the deployed `subscription` Soroban contract. */
  subscriptionContractId: process.env.SUBSCRIPTION_CONTRACT_ID ?? process.env.CONTRACT_ID ?? '',

  /** Address of the deployed `connection` Soroban contract. */
  connectionContractId: process.env.CONNECTION_CONTRACT_ID ?? process.env.CONTRACT_ID ?? '',
  /** Optional fifth contract, indexed for token and role events when deployed. */
  playerTokenContractId: process.env.PLAYER_TOKEN_CONTRACT_ID ?? '',
  /** Live: a rotated JWT_SECRET is used without a restart (strength checked at startup). */
  get jwtSecret(): string {
    if ('jwtSecret' in configOverrides) return configOverrides['jwtSecret'] as string;
    return required('JWT_SECRET');
  },
  set jwtSecret(value: string) {
    configOverrides['jwtSecret'] = value;
  },
  /**
   * SEP-10 server signing keypair secret (Stellar strkey starting with 'S').
   * Must be identical on every backend instance.  See docs/auth.md for
   * configuration details and key-rotation guidance.
   */
  sep10ServerSecret: sep10ServerSecretValue,
  /**
   * Server-side pepper (32-byte hex, e.g. `openssl rand -hex 32`) used to
   * derive `api_keys.lookup_hash`, the indexed deterministic value that lets
   * X-API-Key authentication find a candidate row without scanning the table
   * (#1033).  Must be identical on every backend instance.  See
   * src/utils/apiKeyLookup.ts and docs/auth.md.
   */
  apiKeyLookupSecret: apiKeyLookupSecretValue,
  get platformSecret(): string {
    if ('platformSecret' in configOverrides) return configOverrides['platformSecret'] as string;
    return readSecret('PLATFORM_SECRET') ?? '';
  },
  set platformSecret(value: string) {
    configOverrides['platformSecret'] = value;
  },
  pinata: {
    get apiKey(): string {
      if ('pinata.apiKey' in configOverrides) return configOverrides['pinata.apiKey'] as string;
      return readSecret('PINATA_API_KEY') ?? '';
    },
    set apiKey(value: string) {
      configOverrides['pinata.apiKey'] = value;
    },
    get secret(): string {
      if ('pinata.secret' in configOverrides) return configOverrides['pinata.secret'] as string;
      return readSecret('PINATA_SECRET') ?? '';
    },
    set secret(value: string) {
      configOverrides['pinata.secret'] = value;
    },
    gateway: process.env.PINATA_GATEWAY ?? 'https://gateway.pinata.cloud',
    gateways: process.env.IPFS_GATEWAYS
      ? process.env.IPFS_GATEWAYS.split(',')
          .map((g) => g.trim())
          .filter(Boolean)
      : ['https://gateway.pinata.cloud', 'https://cloudflare-ipfs.com', 'https://ipfs.io'],
  },
  platformFeeBps: parseNumericEnv('PLATFORM_FEE_BPS', process.env.PLATFORM_FEE_BPS, 500, {
    min: 0,
    max: 10000,
    integer: true,
  }),
  /** Live, like jwtSecret (strength checked at startup). */
  get jwtSecretPrevious(): string {
    if ('jwtSecretPrevious' in configOverrides)
      return configOverrides['jwtSecretPrevious'] as string;
    return readSecret('JWT_SECRET_PREVIOUS') ?? '';
  },
  set jwtSecretPrevious(value: string) {
    configOverrides['jwtSecretPrevious'] = value;
  },
  /**
   * Absolute end of the previous-secret grace window (epoch milliseconds).
   * Parsed from `JWT_SECRET_PREVIOUS_UNTIL` (Unix seconds or ISO-8601).
   * `null` means "no explicit expiry" — previous secret stays accepted until
   * operators clear `JWT_SECRET_PREVIOUS`.
   */
  jwtSecretPreviousUntil: (() => {
    const raw = process.env.JWT_SECRET_PREVIOUS_UNTIL?.trim();
    if (!raw) return null as number | null;
    // Pure digits → Unix seconds (or ms if already 13 digits)
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(raw);
    if (Number.isNaN(parsed)) {
      throw new Error(
        'JWT_SECRET_PREVIOUS_UNTIL must be a Unix timestamp (seconds) or ISO-8601 datetime',
      );
    }
    return parsed;
  })(),
  /** Live: src/utils/signer.ts rebuilds its keypair when this rotates. */
  get platformSecretKey(): string {
    if ('platformSecretKey' in configOverrides)
      return configOverrides['platformSecretKey'] as string;
    return readSecret('PLATFORM_SECRET_KEY') ?? '';
  },
  set platformSecretKey(value: string) {
    configOverrides['platformSecretKey'] = value;
  },
  dbDriver: (() => {
    const raw = process.env.DB_DRIVER ?? 'sqlite';
    const valid = envConstants.dbDrivers as readonly string[];
    if (!(valid as readonly string[]).includes(raw)) {
      throw new Error(
        `DB_DRIVER="${raw}" is invalid. Must be one of: ${valid.join(', ')}. ` +
          `Check for typos — an unrecognised value does NOT fall back to SQLite; the server will not start.`,
      );
    }
    return raw as 'sqlite' | 'postgres';
  })(),
  dbPath: process.env.DB_PATH ?? 'scout-off.db',
  databaseUrl: readSecret('DATABASE_URL') ?? '',
  /** Optional comma-separated PostgreSQL read-replica URLs (DATABASE_READ_URLS). */
  databaseReadUrls: (process.env.DATABASE_READ_URLS ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => u.length > 0),
  /** Max replica lag in seconds before a replica is considered unhealthy. */
  databaseReplicaMaxLagSeconds: (() => {
    const raw = process.env.DATABASE_REPLICA_MAX_LAG_SECONDS;
    if (raw === undefined || raw.trim() === '') return 5;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(
        `Invalid DATABASE_REPLICA_MAX_LAG_SECONDS: "${raw}". Must be a non-negative number.`,
      );
    }
    return n;
  })(),
  /** How often read replicas are probed for health/lag (ms). */
  databaseReplicaProbeIntervalMs: parseNumericEnv(
    'DATABASE_REPLICA_PROBE_INTERVAL_MS',
    process.env.DATABASE_REPLICA_PROBE_INTERVAL_MS,
    5000,
    { min: 100, max: 600000, integer: true },
  ),
  /** Replica state older than this is treated as stale/unhealthy (ms). */
  databaseReplicaStalenessMs: parseNumericEnv(
    'DATABASE_REPLICA_STALENESS_MS',
    process.env.DATABASE_REPLICA_STALENESS_MS,
    15000,
    { min: 100, max: 3600000, integer: true },
  ),
  /** Per-probe timeout for a single replica health query (ms). */
  databaseReplicaProbeTimeoutMs: parseNumericEnv(
    'DATABASE_REPLICA_PROBE_TIMEOUT_MS',
    process.env.DATABASE_REPLICA_PROBE_TIMEOUT_MS,
    3000,
    { min: 100, max: 60000, integer: true },
  ),
  /**
   * Read-your-writes window in seconds (#2043): after a mutating request the
   * client is pinned to the primary for this long via the read-after marker.
   */
  databaseReadAfterSeconds: parseNumericEnv(
    'DATABASE_READ_AFTER_SECONDS',
    process.env.DATABASE_READ_AFTER_SECONDS,
    10,
    { min: 1, max: 3600, integer: true },
  ),
  /**
   * Optional dedicated key for signing read-your-writes markers (#2043).
   * When unset, a key is derived from JWT_SECRET via HKDF. Read through the
   * secrets provider so file-based secrets work without an env var.
   */
  get readAfterSecret(): string {
    if ('readAfterSecret' in configOverrides) return configOverrides['readAfterSecret'] as string;
    return readSecret('READ_AFTER_SECRET') ?? '';
  },
  set readAfterSecret(value: string) {
    configOverrides['readAfterSecret'] = value;
  },
  /**
   * Enable SSL/TLS for the PostgreSQL connection.
   *
   * Set DATABASE_SSL=true to enable SSL with certificate verification (the
   * default secure mode).  Set DATABASE_SSL=no-verify to enable SSL but skip
   * certificate verification (useful for self-signed certs in dev/staging; do
   * NOT use in production).  Leave unset or set to false to disable SSL
   * (suitable only for local / private-network Postgres without TLS).
   *
   * Most managed providers (RDS, Heroku, Supabase, Railway, Neon) require
   * SSL — set DATABASE_SSL=true for them.  See docs/postgres-migration.md for
   * per-provider examples.
   */
  databaseSsl: (() => {
    const raw = (process.env.DATABASE_SSL ?? '').toLowerCase();
    if (raw === 'true' || raw === '1' || raw === 'yes') return true as const;
    if (raw === 'no-verify') return 'no-verify' as const;
    return false as const;
  })(),
  /**
   * Max concurrent connections in the PostgreSQL connection pool. Each
   * connection can run one query at a time, so this is effectively the
   * PostgresDriver's concurrency ceiling — requests beyond this queue for a
   * free connection rather than failing. Ignored when DB_DRIVER=sqlite.
   */
  databasePoolSize: parseNumericEnv('DATABASE_POOL_SIZE', process.env.DATABASE_POOL_SIZE, 10, {
    min: 1,
    max: 100,
    integer: true,
  }),
  sqliteBusyTimeoutMs: parseNumericEnv(
    'SQLITE_BUSY_TIMEOUT_MS',
    process.env.SQLITE_BUSY_TIMEOUT_MS,
    5000,
    { min: 1, integer: true },
  ),
  databaseStatementTimeoutMs: parseNumericEnv(
    'DB_STATEMENT_TIMEOUT_MS',
    process.env.DB_STATEMENT_TIMEOUT_MS,
    25000,
    { min: 1, integer: true },
  ),
  databaseQueryTimeoutMs: parseNumericEnv(
    'DB_QUERY_TIMEOUT_MS',
    process.env.DB_QUERY_TIMEOUT_MS,
    30000,
    { min: 1, integer: true },
  ),
  databaseIdleTransactionTimeoutMs: parseNumericEnv(
    'DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS',
    process.env.DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
    60000,
    { min: 1, integer: true },
  ),
  stellarHealthCheckEnabled: process.env.STELLAR_HEALTH_CHECK !== 'false',
  adminWallet: process.env.ADMIN_WALLET ?? '',
  adminWallets: (process.env.ADMIN_WALLETS ?? process.env.ADMIN_WALLET ?? '')
    .split(',')
    .map((w) => w.trim())
    .filter((w) => w.length > 0),
  adminThreshold: parseNumericEnv('ADMIN_THRESHOLD', process.env.ADMIN_THRESHOLD, 1, {
    min: 1,
    integer: true,
  }),

  // ── Admin IP allowlist ─────────────────────────────────────────────────
  /**
   * Comma-separated list of IPv4 addresses/CIDRs allowed on admin endpoints
   * (e.g. "192.168.1.0/24,10.0.0.1"). Empty (the default) disables the
   * allowlist and all IPs pass through. Each entry is validated as an IPv4
   * address or CIDR range at startup; a malformed entry fails config
   * validation instead of being silently ignored.
   */
  admin: {
    ipAllowlist: parseIpAllowlist('ADMIN_IP_ALLOWLIST', process.env.ADMIN_IP_ALLOWLIST, []),
  },

  securityHeaders: {
    hsts: process.env.SECURITY_HSTS ?? 'max-age=31536000; includeSubDomains',
    xContentTypeOptions: process.env.SECURITY_X_CONTENT_TYPE_OPTIONS ?? 'nosniff',
    xFrameOptions: process.env.SECURITY_X_FRAME_OPTIONS ?? 'DENY',
    referrerPolicy: process.env.SECURITY_REFERRER_POLICY ?? 'no-referrer',
    /** Content-Security-Policy value. Override via SECURITY_CSP env var. */
    csp: process.env.SECURITY_CSP ?? "default-src 'none'; frame-ancestors 'none'",
    /** Permissions-Policy value. Override via SECURITY_PERMISSIONS_POLICY env var. */
    permissionsPolicy:
      process.env.SECURITY_PERMISSIONS_POLICY ?? 'camera=(), microphone=(), geolocation=()',
  },
  webhook: {
    enabled: process.env.WEBHOOK_ENABLED === 'true',
    url: process.env.WEBHOOK_URL ?? '',
    // HMAC secret for the legacy single-subscriber webhook (WEBHOOK_URL). Used to seed a
    // row in `webhook_subscriptions` on startup for backward compatibility. Real
    // multi-subscriber deployments should manage subscriptions in the DB instead.
    secret: process.env.WEBHOOK_SECRET ?? '',
    /**
     * Enable legacy single-value signature header (`X-Webhook-Signature: sha256=...`)
     * during the deprecation period. Set to `false` to send only the new versioned
     * header (`X-Webhook-Signature-V1: t=...,v1=...`).
     *
     * Default: true (legacy header enabled) during migration window.
     * Once all subscribers have been verified to support the new header, set to `false`
     * to send only the versioned format.
     */
    enableLegacySignature: process.env.WEBHOOK_LEGACY_SIGNATURE !== 'false',
    /**
     * Per-attempt timeout (ms) for outbound webhook delivery requests (#691).
     * An unresponsive subscriber is aborted after this window and the attempt
     * is treated as a failure, proceeding to retry/backoff or dead-lettering
     * per the existing postWebhookWithRetry logic, rather than hanging
     * indefinitely.
     */
    timeoutMs: parseNumericEnv('WEBHOOK_TIMEOUT_MS', process.env.WEBHOOK_TIMEOUT_MS, 10000, {
      min: 1,
      integer: true,
    }),
    /** Consecutive failed deliveries before a subscription is suspended (#1512). */
    suspendAfterFailures: parseNumericEnv(
      'WEBHOOK_SUSPEND_AFTER_FAILURES',
      process.env.WEBHOOK_SUSPEND_AFTER_FAILURES,
      50,
      { min: 1, integer: true },
    ),
    /** Failures spanning longer than this (ms) also suspend a subscription (#1512). */
    suspendAfterMs: parseNumericEnv(
      'WEBHOOK_SUSPEND_AFTER_MS',
      process.env.WEBHOOK_SUSPEND_AFTER_MS,
      86400000,
      { min: 1000, integer: true },
    ),
    /**
     * Delivery retry policy (#1859). Replaces the previously hard-coded
     * RETRY_OPTIONS constant in src/services/webhooks.ts.
     * - maxRetries: total delivery attempts per webhook (1 = no retry).
     * - retryBaseDelayMs: base delay for full-jitter exponential backoff.
     * - retryMaxDelayMs: upper bound for a single backoff delay.
     */
    maxRetries: parseNumericEnv('WEBHOOK_MAX_RETRIES', process.env.WEBHOOK_MAX_RETRIES, 3, {
      min: 1,
      max: 20,
      integer: true,
    }),
    retryBaseDelayMs: parseNumericEnv(
      'WEBHOOK_RETRY_BASE_DELAY_MS',
      process.env.WEBHOOK_RETRY_BASE_DELAY_MS,
      500,
      { min: 1, max: 600000, integer: true },
    ),
    retryMaxDelayMs: parseNumericEnv(
      'WEBHOOK_RETRY_MAX_DELAY_MS',
      process.env.WEBHOOK_RETRY_MAX_DELAY_MS,
      5000,
      { min: 1, max: 3600000, integer: true },
    ),
    /**
     * Upper bound (ms) on a receiver-supplied `Retry-After` header (#2040).
     * A receiver can otherwise stall a delivery in-process for up to ~24 days.
     * When a receiver asks for a longer delay than this, in-process retries
     * stop and the delivery is dead-lettered with a `not_before` timestamp so
     * the DLQ job retries it later instead of holding a sleeping promise.
     * Defaults to `retryMaxDelayMs` when unset.
     */
    retryAfterMaxMs: (() => {
      const raw = process.env.WEBHOOK_RETRY_AFTER_MAX_MS;
      if (raw === undefined || raw.trim() === '') return undefined as number | undefined;
      return parseNumericEnv('WEBHOOK_RETRY_AFTER_MAX_MS', raw, 5000, {
        min: 1,
        max: 3600000,
        integer: true,
      });
    })(),
    /** Max concurrent indexer webhook deliveries per process (WEBHOOK_DISPATCH_CONCURRENCY). */
    dispatchConcurrency: parseNumericEnv(
      'WEBHOOK_DISPATCH_CONCURRENCY',
      process.env.WEBHOOK_DISPATCH_CONCURRENCY,
      10,
      { min: 1, max: 1000, integer: true },
    ),
    /** Max pending indexer webhook deliveries, excluding running ones (WEBHOOK_DISPATCH_MAX_QUEUE). */
    dispatchMaxQueue: parseNumericEnv(
      'WEBHOOK_DISPATCH_MAX_QUEUE',
      process.env.WEBHOOK_DISPATCH_MAX_QUEUE,
      1000,
      { min: 1, max: 1000000, integer: true },
    ),
  },
  /**
   * Dead-letter queue alerting (#1131).
   * Size threshold: absolute pending+in_progress row count.
   * Rate threshold: inserts within rateWindowMs.
   * Optional PLATFORM_ADMIN_NOTIFY_URL receives a JSON POST on crossing.
   */
  webhookDeadLetterAlert: {
    sizeThreshold: parseNumericEnv(
      'WEBHOOK_DLQ_SIZE_THRESHOLD',
      process.env.WEBHOOK_DLQ_SIZE_THRESHOLD,
      100,
      { min: 1, integer: true },
    ),
    rateThreshold: parseNumericEnv(
      'WEBHOOK_DLQ_RATE_THRESHOLD',
      process.env.WEBHOOK_DLQ_RATE_THRESHOLD,
      50,
      { min: 1, integer: true },
    ),
    rateWindowMs: parseNumericEnv(
      'WEBHOOK_DLQ_RATE_WINDOW_MS',
      process.env.WEBHOOK_DLQ_RATE_WINDOW_MS,
      5 * 60 * 1000,
      { min: 1000, integer: true },
    ),
    adminNotifyUrl: process.env.PLATFORM_ADMIN_NOTIFY_URL ?? '',
  },
  // Symmetric key (32-byte hex, e.g. `openssl rand -hex 32`) used to encrypt
  // webhook_subscriptions.secret at rest (#686). Required in production —
  // see src/utils/webhookSecretCipher.ts and docs/secrets-rotation.md.
  webhookSecretEncryptionKey: process.env.WEBHOOK_SECRET_ENCRYPTION_KEY ?? '',
  webhookSecretEncryptionKeyPrevious: process.env.WEBHOOK_SECRET_ENCRYPTION_KEY_PREVIOUS ?? '',
  // Symmetric key (32-byte hex) for scout_player_notes* content at rest (#1328).
  notesEncryptionKey: process.env.NOTES_ENCRYPTION_KEY ?? '',
  notesEncryptionKeyPrevious: process.env.NOTES_ENCRYPTION_KEY_PREVIOUS ?? '',
  // Keyrings with key ids for online rotation (#1513). Validated at startup below.
  notesEncryptionKeys: process.env.NOTES_ENCRYPTION_KEYS ?? '',
  notesEncryptionActiveKeyId: process.env.NOTES_ENCRYPTION_ACTIVE_KEY_ID ?? '',
  webhookSecretEncryptionKeys: process.env.WEBHOOK_SECRET_ENCRYPTION_KEYS ?? '',
  webhookSecretEncryptionActiveKeyId: process.env.WEBHOOK_SECRET_ENCRYPTION_ACTIVE_KEY_ID ?? '',
  // Online re-encryption job (#1513): rows per batch and pause between batches.
  encryptionReencryptBatchSize: parseNumericEnv(
    'ENCRYPTION_REENCRYPT_BATCH_SIZE',
    process.env.ENCRYPTION_REENCRYPT_BATCH_SIZE,
    100,
    { min: 1, max: 5000, integer: true },
  ),
  encryptionReencryptIntervalMs: parseNumericEnv(
    'ENCRYPTION_REENCRYPT_INTERVAL_MS',
    process.env.ENCRYPTION_REENCRYPT_INTERVAL_MS,
    1000,
    { min: 10, max: 3600000, integer: true },
  ),
  rateLimit: {
    enabled: process.env.RATE_LIMIT_ENABLED !== 'false',
    windowMs: parseNumericEnv('RATE_LIMIT_WINDOW_MS', process.env.RATE_LIMIT_WINDOW_MS, 60000, {
      min: 1,
      integer: true,
    }),
    max: parseNumericEnv(
      'RATE_LIMIT_MAX',
      process.env.RATE_LIMIT_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 60,
      { min: 1, integer: true },
    ),
  },
  ipReputation: {
    // Per-hour decay rate applied to reputation scores (0–1).
    decayRate: parseNumericEnv(
      'IP_REPUTATION_DECAY_RATE',
      process.env.IP_REPUTATION_DECAY_RATE,
      0.1,
      {
        min: 0,
        max: 1,
      },
    ),
    // Disabled by default in tests: supertest sends every request from the
    // same loopback IP, so the many negative-path (401/403) assertions a
    // single test file exercises would otherwise accumulate enough
    // AUTH_FAILURE/ERROR_4XX points within one process to trip the
    // 'blocked' tier and 429 unrelated, later requests in the same file.
    enabled:
      process.env.IP_REPUTATION_ENABLED !== undefined
        ? process.env.IP_REPUTATION_ENABLED !== 'false'
        : process.env.NODE_ENV !== 'test',
    // Point weights applied by the reputation middleware. Configurable so
    // operators can tune sensitivity without a code change.
    points: {
      rateLimitHit: parseNumericEnv(
        'IP_REPUTATION_POINTS_RATE_LIMIT_HIT',
        process.env.IP_REPUTATION_POINTS_RATE_LIMIT_HIT,
        5,
        { min: 0, integer: true },
      ),
      error4xx: parseNumericEnv(
        'IP_REPUTATION_POINTS_ERROR_4XX',
        process.env.IP_REPUTATION_POINTS_ERROR_4XX,
        1,
        { min: 0, integer: true },
      ),
      error5xx: parseNumericEnv(
        'IP_REPUTATION_POINTS_ERROR_5XX',
        process.env.IP_REPUTATION_POINTS_ERROR_5XX,
        2,
        { min: 0, integer: true },
      ),
      authFailure: parseNumericEnv(
        'IP_REPUTATION_POINTS_AUTH_FAILURE',
        process.env.IP_REPUTATION_POINTS_AUTH_FAILURE,
        10,
        { min: 0, integer: true },
      ),
      badUserAgent: parseNumericEnv(
        'IP_REPUTATION_POINTS_BAD_USER_AGENT',
        process.env.IP_REPUTATION_POINTS_BAD_USER_AGENT,
        20,
        { min: 0, integer: true },
      ),
    },
    // Enforced per-minute request budget for IPs in the 'restricted' tier.
    // Enforced by the reputation middleware against the shared rate-limit
    // store; health and metrics endpoints are exempt.
    restrictedRateLimit: {
      windowMs: parseNumericEnv(
        'IP_REPUTATION_RESTRICTED_WINDOW_MS',
        process.env.IP_REPUTATION_RESTRICTED_WINDOW_MS,
        60000,
        { min: 1, integer: true },
      ),
      max: parseNumericEnv(
        'IP_REPUTATION_RESTRICTED_MAX',
        process.env.IP_REPUTATION_RESTRICTED_MAX,
        5,
        { min: 1, integer: true },
      ),
    },
  },
  authRateLimit: {
    windowMs: parseNumericEnv(
      'AUTH_RATE_LIMIT_WINDOW_MS',
      process.env.AUTH_RATE_LIMIT_WINDOW_MS,
      60000,
      { min: 1, integer: true },
    ),
    ipMax: parseNumericEnv('AUTH_RATE_LIMIT_IP_MAX', process.env.AUTH_RATE_LIMIT_IP_MAX, 60, {
      min: 1,
      integer: true,
    }),
    max: parseNumericEnv(
      'AUTH_RATE_LIMIT_MAX',
      process.env.AUTH_RATE_LIMIT_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 5,
      { min: 1, integer: true },
    ),
  },
  playerImportRateLimit: {
    windowMs: parseNumericEnv(
      'PLAYER_IMPORT_RATE_LIMIT_WINDOW_MS',
      process.env.PLAYER_IMPORT_RATE_LIMIT_WINDOW_MS,
      60000,
      { min: 1, integer: true },
    ),
    max: parseNumericEnv(
      'PLAYER_IMPORT_RATE_LIMIT_MAX',
      process.env.PLAYER_IMPORT_RATE_LIMIT_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 5,
      { min: 1, integer: true },
    ),
  },
  // Stricter than the default walletRateLimit() pool (#1037): this endpoint's
  // entire purpose is to make the backend issue an outbound HTTP request to a
  // caller-supplied URL, so its per-wallet cost is much higher than a normal
  // write. Tuned to the same 5/min ceiling as admin bulk-import.
  webhookTestRateLimit: {
    windowMs: parseNumericEnv(
      'WEBHOOK_TEST_RATE_LIMIT_WINDOW_MS',
      process.env.WEBHOOK_TEST_RATE_LIMIT_WINDOW_MS,
      60000,
      { min: 1, integer: true },
    ),
    max: parseNumericEnv(
      'WEBHOOK_TEST_RATE_LIMIT_MAX',
      process.env.WEBHOOK_TEST_RATE_LIMIT_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 5,
      { min: 1, integer: true },
    ),
  },
  // Per-wallet rate limit for the expensive scout read endpoints (#2067):
  // recommendations (scores up to 10,000 players on cache miss), saved-search
  // run (two player queries), and the dashboard (several unbounded queries plus
  // a Soroban simulation). Keyed by authenticated account (`wallet:<account>`)
  // so one wallet cannot drive sustained heavy load, and cycling pageSize /
  // cursor values cannot defeat the recommendations cache.
  scoutExpensiveRateLimit: {
    windowMs: parseNumericEnv(
      'SCOUT_EXPENSIVE_RATE_WINDOW_MS',
      process.env.SCOUT_EXPENSIVE_RATE_WINDOW_MS,
      60000,
      { min: 1, integer: true },
    ),
    max: parseNumericEnv(
      'SCOUT_EXPENSIVE_RATE_MAX',
      process.env.SCOUT_EXPENSIVE_RATE_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 30,
      { min: 1, integer: true },
    ),
  },
  // Per-player milestone submission rate limit (#1137): guards against a
  // validator (or compromised key) flooding a single player's milestone history.
  // Default: 10 submissions per player per hour.
  milestonePlayerRateLimit: {
    windowMs: parseNumericEnv(
      'MILESTONE_PLAYER_RATE_WINDOW_MS',
      process.env.MILESTONE_PLAYER_RATE_WINDOW_MS,
      3_600_000,
      { min: 1, integer: true },
    ),
    max: parseNumericEnv(
      'MILESTONE_PLAYER_RATE_MAX',
      process.env.MILESTONE_PLAYER_RATE_MAX,
      process.env.NODE_ENV === 'test' ? 1000 : 10,
      { min: 1, integer: true },
    ),
  },
  bodyLimit: {
    // Maximum JSON payload size (default: 1MB)
    json: process.env.JSON_PAYLOAD_LIMIT ?? '1mb',
    // Upload endpoints (player registration, milestone evidence) accept larger payloads (default: 10MB)
    upload: process.env.UPLOAD_PAYLOAD_LIMIT ?? '10mb',
    // Auth endpoints are restricted to small payloads to prevent DoS (default: 1KB)
    auth: '1kb',
  },
  corsAllowedOrigins,
  allowedOrigins: corsAllowedOrigins,
  corsWildcardPatterns,
  logLevel: (process.env.LOG_LEVEL ?? ENV_LOG_LEVEL[nodeEnv]) as LogLevel,
  showErrorDetails: nodeEnv === 'development' || nodeEnv === 'test',
  useMockServices: nodeEnv === 'development' || nodeEnv === 'test',
  backfillFromLedger: process.env.INDEXER_BACKFILL_FROM_LEDGER
    ? parseNumericEnv('INDEXER_BACKFILL_FROM_LEDGER', process.env.INDEXER_BACKFILL_FROM_LEDGER, 0, {
        min: 0,
        integer: true,
      })
    : null,
  /** Subscription grace period in hours after expiry during which access is still granted. */
  subscriptionGracePeriodHours: parseNumericEnv(
    'SUBSCRIPTION_GRACE_PERIOD_HOURS',
    process.env.SUBSCRIPTION_GRACE_PERIOD_HOURS,
    24,
    { min: 0, integer: true },
  ),
  /** Global request timeout in milliseconds before the server responds with 503. */
  requestTimeoutMs: parseNumericEnv('REQUEST_TIMEOUT_MS', process.env.REQUEST_TIMEOUT_MS, 30000, {
    min: 1,
    integer: true,
  }),
  /**
   * HTTP server socket timeouts (#1593). keepAliveTimeoutMs must be shorter
   * than the load balancer's idle timeout to avoid 502s on reused sockets,
   * and headersTimeoutMs must be greater than keepAliveTimeoutMs (enforced
   * below). requestTimeoutMs here applies to receiving the request, not to
   * long-lived SSE response streams.
   */
  http: {
    keepAliveTimeoutMs: parseNumericEnv(
      'HTTP_KEEP_ALIVE_TIMEOUT_MS',
      process.env.HTTP_KEEP_ALIVE_TIMEOUT_MS,
      65000,
      { min: 1, integer: true },
    ),
    headersTimeoutMs: parseNumericEnv(
      'HTTP_HEADERS_TIMEOUT_MS',
      process.env.HTTP_HEADERS_TIMEOUT_MS,
      66000,
      { min: 1, integer: true },
    ),
    requestTimeoutMs: parseNumericEnv(
      'HTTP_REQUEST_TIMEOUT_MS',
      process.env.HTTP_REQUEST_TIMEOUT_MS,
      120000,
      { min: 1, integer: true },
    ),
  },
  /** Minimum age a dead-lettered webhook must reach before auto-retry (ms). */
  webhookDlqMinAgeMs: parseNumericEnv(
    'WEBHOOK_DLQ_MIN_AGE_MS',
    process.env.WEBHOOK_DLQ_MIN_AGE_MS,
    10 * 60 * 1000,
    { min: 0, integer: true },
  ),
  /** Age after which a webhook DLQ row lock is considered abandoned (ms). */
  webhookDlqStaleLockMs: parseNumericEnv(
    'WEBHOOK_DLQ_STALE_LOCK_MS',
    process.env.WEBHOOK_DLQ_STALE_LOCK_MS,
    15 * 60 * 1000,
    { min: 1, integer: true },
  ),
  /** How long a duplicate request waits for an in-progress idempotent request to finish (ms, #1973). */
  IDEMPOTENCY_IN_PROGRESS_WAIT_MS: parseNumericEnv(
    'IDEMPOTENCY_IN_PROGRESS_WAIT_MS',
    process.env.IDEMPOTENCY_IN_PROGRESS_WAIT_MS,
    5000,
    { min: 0, integer: true },
  ),
  /** Maximum items returned per scout dashboard section. */
  scoutDashboardSectionLimit: parseNumericEnv(
    'SCOUT_DASHBOARD_SECTION_LIMIT',
    process.env.SCOUT_DASHBOARD_SECTION_LIMIT,
    10,
    { min: 1, max: 50, integer: true },
  ),
  /** Maximum length of a scout note's content (characters). */
  SCOUT_NOTE_MAX_LENGTH: parseNumericEnv(
    'SCOUT_NOTE_MAX_LENGTH',
    process.env.SCOUT_NOTE_MAX_LENGTH,
    2000,
    { min: 1, integer: true },
  ),
  /** Maximum GraphQL selection-set nesting depth. */
  graphqlMaxDepth: parseNumericEnv('GRAPHQL_MAX_DEPTH', process.env.GRAPHQL_MAX_DEPTH, 5, {
    min: 1,
    integer: true,
  }),
  /** Maximum GraphQL query cost per operation. */
  graphqlMaxQueryCost: parseNumericEnv(
    'GRAPHQL_MAX_QUERY_COST',
    process.env.GRAPHQL_MAX_QUERY_COST,
    135,
    { min: 1, integer: true },
  ),
  /** Lease expiry for pending idempotency claims (ms). A crashed request releases its claim after this window. */
  idempotencyLeaseMs: parseNumericEnv(
    'IDEMPOTENCY_LEASE_MS',
    process.env.IDEMPOTENCY_LEASE_MS,
    35000,
    { min: 1000, integer: true },
  ),
  /**
   * Bounded Soroban transaction-confirmation poll window (ms). When a
   * submitted pay_to_contact/subscribe transaction has not reached a final
   * status (SUCCESS/FAILED) within this window, the payment is reported as
   * failed rather than treated as confirmed (Issue #761).
   */
  txConfirmationTimeoutMs: parseNumericEnv(
    'TX_CONFIRMATION_TIMEOUT_MS',
    process.env.TX_CONFIRMATION_TIMEOUT_MS,
    60000,
    { min: 1000, integer: true },
  ),
  /** Per-request HTTP timeout for Pinata/IPFS axios calls (ms). */
  ipfsHttpTimeoutMs: parseNumericEnv(
    'IPFS_HTTP_TIMEOUT_MS',
    process.env.IPFS_HTTP_TIMEOUT_MS,
    15000,
    { min: 1, integer: true },
  ),
  /** Per-request HTTP timeout for Soroban RPC / Stellar SDK calls (ms). */
  stellarRpcTimeoutMs: parseNumericEnv(
    'STELLAR_RPC_TIMEOUT_MS',
    process.env.STELLAR_RPC_TIMEOUT_MS,
    15000,
    { min: 1, integer: true },
  ),

  // ── Soroban transaction submission (#2024) ────────────────────────────────
  // Controls how `submitAndConfirm()` (src/services/stellarCore.ts) handles
  // TRY_AGAIN_LATER, DUPLICATE and fee surges when submitting transactions.
  sorobanSubmission: {
    /** Maximum inclusion fee (stroops) the routine will bump up to. */
    maxInclusionFeeStroops: parseNumericEnv(
      'SOROBAN_MAX_INCLUSION_FEE_STROOPS',
      process.env.SOROBAN_MAX_INCLUSION_FEE_STROOPS,
      1_000_000,
      { min: 1, integer: true },
    ),
    /** Maximum number of resubmissions (TRY_AGAIN_LATER / fee bumps) per transaction. */
    maxResubmissions: parseNumericEnv(
      'SOROBAN_MAX_RESUBMISSIONS',
      process.env.SOROBAN_MAX_RESUBMISSIONS,
      5,
      { min: 0, max: 50, integer: true },
    ),
    /** Base delay (ms) for exponential backoff between resubmissions. */
    backoffBaseMs: parseNumericEnv(
      'SOROBAN_RESUBMIT_BACKOFF_BASE_MS',
      process.env.SOROBAN_RESUBMIT_BACKOFF_BASE_MS,
      500,
      { min: 1, max: 60000, integer: true },
    ),
    /** Cap (ms) for a single backoff delay between resubmissions. */
    backoffCapMs: parseNumericEnv(
      'SOROBAN_RESUBMIT_BACKOFF_CAP_MS',
      process.env.SOROBAN_RESUBMIT_BACKOFF_CAP_MS,
      10_000,
      { min: 1, max: 600000, integer: true },
    ),
    /** Base delay (ms) for the exponential confirmation poll backoff. */
    pollBackoffBaseMs: parseNumericEnv(
      'SOROBAN_POLL_BACKOFF_BASE_MS',
      process.env.SOROBAN_POLL_BACKOFF_BASE_MS,
      1_000,
      { min: 1, max: 60000, integer: true },
    ),
    /** Cap (ms) for a single confirmation poll delay. */
    pollBackoffCapMs: parseNumericEnv(
      'SOROBAN_POLL_BACKOFF_CAP_MS',
      process.env.SOROBAN_POLL_BACKOFF_CAP_MS,
      10_000,
      { min: 1, max: 600000, integer: true },
    ),
    /**
     * Platform fee-bump account secret (optional). When set, transactions that
     * fail with `txInsufficientFee` may be wrapped in a fee-bump transaction
     * signed by this account instead of rebuilding the inner transaction.
     */
    feeBumpSecret: readSecret('SOROBAN_FEE_BUMP_SECRET') ?? '',
    /** Maximum fee (stroops) the fee-bump account will pay for a wrapped transaction. */
    feeBumpMaxFeeStroops: parseNumericEnv(
      'SOROBAN_FEE_BUMP_MAX_FEE_STROOPS',
      process.env.SOROBAN_FEE_BUMP_MAX_FEE_STROOPS,
      2_000_000,
      { min: 1, integer: true },
    ),
  },
  requestLog: {
    skipPaths: (
      process.env.LOG_SKIP_PATHS ?? '/health,/health/liveness,/health/readiness,/ready,/metrics'
    )
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
    sampleRate: parseNumericEnv('LOG_SAMPLE_RATE', process.env.LOG_SAMPLE_RATE, 1, {
      min: 0,
      max: 1,
      integer: false,
    }),
  },
  /** TTL for player list cache entries in milliseconds. */
  playerCacheTtlMs: parseNumericEnv('PLAYER_CACHE_TTL_MS', process.env.PLAYER_CACHE_TTL_MS, 60000, {
    min: 0,
    integer: true,
  }),

  /**
   * Cache key namespace prefix. Prepended to every key written to the cache
   * store so that two deployments (e.g. staging + production) sharing the
   * same Redis instance cannot collide (#672).
   *
   * Defaults to the current NODE_ENV so keys are always environment-scoped
   * without any explicit operator configuration. Override with CACHE_NAMESPACE
   * to distinguish blue/green pairs or other same-environment deployments that
   * share infrastructure.
   *
   * Example: with CACHE_NAMESPACE=production, the key `players:list:…` is
   * stored under `production:players:list:…` in Redis.
   */
  cacheNamespace: process.env.CACHE_NAMESPACE ?? (rawNodeEnv || 'development'),

  /**
   * Default API key expiry in days. Keys issued without an explicit
   * expiresInDays value expire after this many days from issuance (#674).
   * Set to 0 to disable the default expiry (not recommended for production).
   */
  apiKeyDefaultTtlDays: parseNumericEnv(
    'API_KEY_DEFAULT_TTL_DAYS',
    process.env.API_KEY_DEFAULT_TTL_DAYS,
    90,
    { min: 0, integer: true },
  ),

  /** Access token TTL in seconds (default: 15 minutes). Configurable via JWT_ACCESS_TTL_SECONDS. */
  jwtAccessTtlSeconds: parseNumericEnv(
    'JWT_ACCESS_TTL_SECONDS',
    process.env.JWT_ACCESS_TTL_SECONDS,
    900,
    { min: 1, integer: true },
  ),

  /** Refresh token TTL in seconds (default: 7 days). */
  jwtRefreshTtlSeconds: 7 * 24 * 60 * 60,

  /**
   * How long a trial offer remains open for accept/reject, in milliseconds.
   * After this window the offer is considered expired and cannot be responded to.
   * Default: 30 days. Set TRIAL_OFFER_TTL_MS=0 to disable expiry (not recommended).
   */
  trialOfferTtlMs: parseNumericEnv(
    'TRIAL_OFFER_TTL_MS',
    process.env.TRIAL_OFFER_TTL_MS,
    30 * 24 * 60 * 60 * 1000,
    { min: 0, integer: true },
  ),

  playerImport: {
    /** Maximum number of rows accepted per bulk player import request. */
    maxBatchSize: parseNumericEnv(
      'PLAYER_IMPORT_MAX_BATCH',
      process.env.PLAYER_IMPORT_MAX_BATCH,
      500,
      { min: 1, integer: true },
    ),
    /** Maximum concurrent IPFS pin calls while preparing an import batch (#1794). */
    concurrency: parseNumericEnv(
      'PLAYER_IMPORT_CONCURRENCY',
      process.env.PLAYER_IMPORT_CONCURRENCY,
      3,
      { min: 1, integer: true },
    ),
  },

  // When set, the search cache (src/services/cache.ts) uses Redis so cache
  // state is shared across multiple backend instances. When unset (default),
  // it falls back to an in-memory Map — no setup required for local dev/CI.
  redisUrl: process.env.REDIS_URL || '',

  /** In-memory search cache max entries; LRU eviction applies after TTL expiry (default: 1000). */
  searchCacheMaxEntries: parseNumericEnv(
    'SEARCH_CACHE_MAX_ENTRIES',
    process.env.SEARCH_CACHE_MAX_ENTRIES,
    1000,
    { min: 1, integer: true },
  ),

  /** TTL for pinJson deduplication cache entries in milliseconds (default: 5 min). */
  pinJsonCacheTtlMs: parseNumericEnv(
    'PIN_JSON_CACHE_TTL_MS',
    process.env.PIN_JSON_CACHE_TTL_MS,
    300000,
    { min: 0, integer: true },
  ),

  /** Age threshold for pending pins before reconciliation in milliseconds (default: 5 min). */
  ipfsReconcileAgeMs: parseNumericEnv(
    'IPFS_RECONCILE_AGE_MS',
    process.env.IPFS_RECONCILE_AGE_MS,
    300000,
    { min: 0, integer: true },
  ),

  /** Scheduled interval for IPFS pending pin reconciliation in milliseconds (default: 60s). */
  ipfsReconcileIntervalMs: parseNumericEnv(
    'IPFS_RECONCILE_INTERVAL_MS',
    process.env.IPFS_RECONCILE_INTERVAL_MS,
    60000,
    { min: 1000, integer: true },
  ),

  /** Interval for IPFS pending-pin retry attempts in milliseconds (default: 30s, min: 5s). */
  ipfsPinRetryIntervalMs: parseNumericEnv(
    'IPFS_PIN_RETRY_INTERVAL_MS',
    process.env.IPFS_PIN_RETRY_INTERVAL_MS,
    30000,
    { min: 5000, integer: true },
  ),

  /** Max attempts before expiring a stuck pending pin during reconciliation (default: 5). */
  ipfsReconcileMaxAttempts: parseNumericEnv(
    'IPFS_RECONCILE_MAX_ATTEMPTS',
    process.env.IPFS_RECONCILE_MAX_ATTEMPTS,
    5,
    { min: 1, integer: true },
  ),

  /** Maximum evidence file size in bytes (default: 50 MB). */
  evidenceMaxBytes: parseNumericEnv(
    'EVIDENCE_MAX_BYTES',
    process.env.EVIDENCE_MAX_BYTES,
    50 * 1024 * 1024,
    { min: 1, integer: true },
  ),
  evidenceValidatorBytesPerHour: parseNumericEnv(
    'EVIDENCE_VALIDATOR_BYTES_PER_HOUR',
    process.env.EVIDENCE_VALIDATOR_BYTES_PER_HOUR,
    500 * 1024 * 1024,
    { min: 1, integer: true },
  ),

  /** TTL for multi-admin action proposals in milliseconds (default: 1 hour). */
  adminActionTtlMs: parseNumericEnv(
    'ADMIN_ACTION_TTL_MS',
    process.env.ADMIN_ACTION_TTL_MS,
    3600000,
    { min: 1, integer: true },
  ),

  /** Minimum response size in bytes to trigger compression (default: 1024 bytes). */
  compressionThresholdBytes: parseNumericEnv(
    'COMPRESSION_THRESHOLD',
    process.env.COMPRESSION_THRESHOLD ?? process.env.COMPRESSION_THRESHOLD_BYTES,
    1024,
    { min: 1, integer: true },
  ),

  /**
   * Log redaction configuration for sensitive data in production logs.
   * In development, redaction is always disabled (pass-through).
   */
  logRedaction: {
    /** Enable redaction in non-development environments (default: true for staging/production) */
    enabled: nodeEnv !== 'development' && process.env.LOG_REDACTION_ENABLED !== 'false',
    /** Number of characters to preserve at the start of masked wallet addresses (default: 1) */
    walletPrefixLength: parseNumericEnv(
      'LOG_REDACTION_WALLET_PREFIX',
      process.env.LOG_REDACTION_WALLET_PREFIX,
      1,
      { min: 1, max: 10, integer: true },
    ),
    /** Number of characters to preserve at the end of masked wallet addresses (default: 4) */
    walletSuffixLength: parseNumericEnv(
      'LOG_REDACTION_WALLET_SUFFIX',
      process.env.LOG_REDACTION_WALLET_SUFFIX,
      4,
      { min: 1, max: 10, integer: true },
    ),
    /** Hash correlation IDs instead of logging them raw (default: false) */
    hashCorrelationIds: process.env.LOG_REDACTION_HASH_CORRELATION_IDS === 'true',
  },

  /**
   * Tier divergence reconciliation job config (#1132).
   * Compares derived (off-chain) tier against stored progress_level and
   * emits scout_off_tier_divergence_total + structured log per mismatch.
   *
   * TIER_DIVERGENCE_INTERVAL_MS  — how often to run (default: 5 min)
   * TIER_DIVERGENCE_SAMPLE_SIZE  — max players to check per run (default: 100)
   */
  tierDivergence: {
    intervalMs: parseNumericEnv(
      'TIER_DIVERGENCE_INTERVAL_MS',
      process.env.TIER_DIVERGENCE_INTERVAL_MS,
      300_000,
      { min: 1000, integer: true },
    ),
    sampleSize: parseNumericEnv(
      'TIER_DIVERGENCE_SAMPLE_SIZE',
      process.env.TIER_DIVERGENCE_SAMPLE_SIZE,
      100,
      { min: 1, integer: true },
    ),
  },

  // ── Sensitive-read auditing (#1531) ────────────────────────────────────
  // Records admin/owner reads of sensitive data (audit trail, exports,
  // webhook deliveries, notes, API-key listings) in the hash-chained audit
  // log. Enabled by default in production; set AUDIT_READS_ENABLED=false to
  // turn it off if audit volume becomes a problem.
  auditReads: {
    enabled: (() => {
      const raw = process.env.AUDIT_READS_ENABLED;
      if (raw === undefined || raw.trim() === '') return nodeEnv === 'production';
      return ['true', '1', 'yes'].includes(raw.trim().toLowerCase());
    })(),
  },

  // ── Audit-log hash-chain verification (#1539) ──────────────────────────
  // The scheduled job verifies new audit rows incrementally once an hour and
  // walks the whole chain weekly, catching edits to already-verified rows.
  auditVerify: {
    intervalMs: parseNumericEnv(
      'AUDIT_VERIFY_INTERVAL_MS',
      process.env.AUDIT_VERIFY_INTERVAL_MS,
      3_600_000,
      { min: 1000, integer: true },
    ),
    fullIntervalMs: parseNumericEnv(
      'AUDIT_FULL_VERIFY_INTERVAL_MS',
      process.env.AUDIT_FULL_VERIFY_INTERVAL_MS,
      604_800_000,
      { min: 60_000, integer: true },
    ),
    batchSize: parseNumericEnv(
      'AUDIT_VERIFY_BATCH_SIZE',
      process.env.AUDIT_VERIFY_BATCH_SIZE,
      5_000,
      { min: 1, integer: true },
    ),
    /** Optional SSRF-safe GET webhook fired when a break is detected. */
    alertWebhookUrl: process.env.AUDIT_ALERT_WEBHOOK_URL?.trim() || null,
  },

  // ── Readiness / health check timeouts ──────────────────────────────────
  // Per-component timeout for readiness probes (#1317)
  readiness: {
    timeouts: {
      dbMs: parseNumericEnv('READINESS_DB_TIMEOUT_MS', process.env.READINESS_DB_TIMEOUT_MS, 2000, {
        min: 100,
        max: 30000,
        integer: true,
      }),
      ipfsMs: parseNumericEnv(
        'READINESS_IPFS_TIMEOUT_MS',
        process.env.READINESS_IPFS_TIMEOUT_MS,
        5000,
        { min: 100, max: 30000, integer: true },
      ),
      stellarMs: parseNumericEnv(
        'READINESS_STELLAR_TIMEOUT_MS',
        process.env.READINESS_STELLAR_TIMEOUT_MS,
        5000,
        { min: 100, max: 30000, integer: true },
      ),
    },
    maxLag: parseNumericEnv('READINESS_MAX_LAG', process.env.READINESS_MAX_LAG, 100, {
      min: 0,
      integer: true,
    }),
    gracePeriodMs: parseNumericEnv(
      'READINESS_GRACE_PERIOD_MS',
      process.env.READINESS_GRACE_PERIOD_MS,
      5 * 60 * 1000,
      { min: 0, integer: true },
    ),
  },

  // ── SSE settings ──────────────────────────────────────────────────────

  // ── Shutdown configuration ────────────────────────────────────────────
  shutdown: {
    timeoutMs: parseNumericEnv('SHUTDOWN_TIMEOUT_MS', process.env.SHUTDOWN_TIMEOUT_MS, 10_000, {
      min: 1_000,
      max: 600_000,
      integer: true,
    }),
    prestopDelayMs: parseNumericEnv(
      'SHUTDOWN_PRESTOP_DELAY_MS',
      process.env.SHUTDOWN_PRESTOP_DELAY_MS,
      0,
      { min: 0, max: 120_000, integer: true },
    ),
    /** In-flight request drain window. Unset: half of timeoutMs (see src/shutdown.ts). */
    requestDrainMs: process.env.SHUTDOWN_REQUEST_DRAIN_MS?.trim()
      ? parseNumericEnv('SHUTDOWN_REQUEST_DRAIN_MS', process.env.SHUTDOWN_REQUEST_DRAIN_MS, 0, {
          min: 0,
          max: 600000,
          integer: true,
        })
      : undefined,
    /** Slice of the budget reserved for Redis/DB/tracing cleanup. */
    cleanupReserveMs: parseNumericEnv(
      'SHUTDOWN_CLEANUP_RESERVE_MS',
      process.env.SHUTDOWN_CLEANUP_RESERVE_MS,
      2_000,
      { min: 0, max: 600000, integer: true },
    ),
  },

  // ── Server-Sent Events (SSE) ──────────────────────────────────────────
  // Read through the getters in src/routes/events.ts; tests override these
  // fields directly (e.g. `config.sse.maxConnections = 1`).
  sse: {
    /** Interval between keep-alive pings sent to SSE clients (ms). */
    keepaliveIntervalMs: parseNumericEnv(
      'SSE_KEEPALIVE_INTERVAL_MS',
      process.env.SSE_KEEPALIVE_INTERVAL_MS,
      15000,
      { min: 1000, max: 120000, integer: true },
    ),
    /** Interval for shared SSE auth sweep (re-check revocations, blocklists) (ms). */
    authSweepIntervalMs: parseNumericEnv(
      'SSE_AUTH_SWEEP_INTERVAL_MS',
      process.env.SSE_AUTH_SWEEP_INTERVAL_MS,
      30000,
      { min: 1000, max: 600000, integer: true },
    ),
    /** Max concurrent SSE connections (0 = unlimited). */
    maxConnections: parseNumericEnv('SSE_MAX_CONNECTIONS', process.env.SSE_MAX_CONNECTIONS, 0, {
      min: 0,
      integer: true,
    }),
    /** Max concurrent SSE connections per authenticated wallet (0 = unlimited). */
    maxConnectionsPerWallet: parseNumericEnv(
      'SSE_MAX_CONNECTIONS_PER_WALLET',
      process.env.SSE_MAX_CONNECTIONS_PER_WALLET,
      5,
      { min: 0, integer: true },
    ),
    /** Base retry interval for SSE reconnect hints (ms); jitter is added per connection. */
    retryMs: parseNumericEnv('SSE_RETRY_MS', process.env.SSE_RETRY_MS, 5000, {
      min: 1,
      max: 300000,
      integer: true,
    }),
    /** Maximum SSE session lifetime in milliseconds (default 24 hours). */
    maxSessionMs: parseNumericEnv(
      'SSE_MAX_SESSION_MS',
      process.env.SSE_MAX_SESSION_MS,
      24 * 60 * 60 * 1000,
      { min: 1, max: 7 * 24 * 60 * 60 * 1000, integer: true },
    ),
  },

  // ── Validator milestone evidence rate limit ───────────────────────────
  // Read through the getters in src/routes/validator.ts.
  milestoneRateLimit: {
    windowMs: parseNumericEnv(
      'MILESTONE_RATE_WINDOW_MS',
      process.env.MILESTONE_RATE_WINDOW_MS,
      60_000,
      { min: 1, max: 24 * 60 * 60 * 1000, integer: true },
    ),
    max: parseNumericEnv('MILESTONE_RATE_MAX', process.env.MILESTONE_RATE_MAX, 10, {
      min: 1,
      max: 100_000,
      integer: true,
    }),
  },

  // ── Read-your-writes replica routing ──────────────────────────────────
  readYourWrites: {
    /** Seconds a client's X-Read-After marker stays valid (1–3600). */
    readAfterSeconds: parseNumericEnv(
      'DATABASE_READ_AFTER_SECONDS',
      process.env.DATABASE_READ_AFTER_SECONDS,
      10,
      { min: 1, max: 3600, integer: true },
    ),
  },

  // ── In-memory cache limits and TTLs ───────────────────────────────────
  // Read at use time so tests can override fields directly.
  cache: {
    /** Max entries in src/services/inMemoryCacheStore.ts before eviction. */
    maxEntries: parseNumericEnv('CACHE_MAX_ENTRIES', process.env.CACHE_MAX_ENTRIES, 1000, {
      min: 1,
      integer: true,
    }),
    /** Max entries in the in-memory store in src/services/cacheStore.ts (LRU eviction). */
    maxSize: parseNumericEnv('CACHE_MAX_SIZE', process.env.CACHE_MAX_SIZE, 1000, {
      min: 1,
      integer: true,
    }),
    /** Max entries in the process-local bounded player cache (src/services/cache.ts). */
    playerMaxSize: parseNumericEnv(
      'PLAYER_CACHE_MAX_SIZE',
      process.env.PLAYER_CACHE_MAX_SIZE,
      1000,
      { min: 1, integer: true },
    ),
    /** TTL for synchronous feature-flag lookups (ms). 0 disables caching. */
    featureFlagTtlMs: parseNumericEnv(
      'FEATURE_FLAG_CACHE_TTL_MS',
      process.env.FEATURE_FLAG_CACHE_TTL_MS,
      5000,
      { min: 0, integer: true },
    ),
    /** TTL for cached wallet-blocklist entries (ms). 0 disables caching. */
    walletBlocklistTtlMs: parseNumericEnv(
      'WALLET_BLOCKLIST_CACHE_TTL_MS',
      process.env.WALLET_BLOCKLIST_CACHE_TTL_MS,
      30000,
      { min: 0, integer: true },
    ),
  },

  // ── Reindexing / catch-up mode ────────────────────────────────────────
  // Batch sizes are capped at 10 000 ledgers, the maximum reindex range
  // (MAX_REINDEX_RANGE in src/services/reindexService.ts).
  reindex: {
    /** Ledgers processed per batch in steady-state mode. */
    batchSize: parseNumericEnv('REINDEX_BATCH_SIZE', process.env.REINDEX_BATCH_SIZE, 100, {
      min: 1,
      max: 10000,
      integer: true,
    }),
    /** Delay between reindex batches in steady-state mode (ms). */
    batchDelayMs: parseNumericEnv(
      'REINDEX_BATCH_DELAY_MS',
      process.env.REINDEX_BATCH_DELAY_MS,
      50,
      { min: 0, max: 60000, integer: true },
    ),
    /** Ledgers processed per batch in catch-up mode (further capped at 1 000 by the service). */
    catchupBatchSize: parseNumericEnv(
      'REINDEX_CATCHUP_BATCH_SIZE',
      process.env.REINDEX_CATCHUP_BATCH_SIZE,
      500,
      { min: 1, max: 10000, integer: true },
    ),
    /** Remaining-ledger threshold above which catch-up mode activates. */
    catchupThreshold: parseNumericEnv(
      'REINDEX_CATCHUP_THRESHOLD',
      process.env.REINDEX_CATCHUP_THRESHOLD,
      500,
      { min: 1, integer: true },
    ),
    /** Backoff when RPC returns rate-limit errors during reindex (ms). */
    rateLimitBackoffMs: parseNumericEnv(
      'REINDEX_RATE_LIMIT_BACKOFF_MS',
      process.env.REINDEX_RATE_LIMIT_BACKOFF_MS,
      2000,
      { min: 1, max: 300000, integer: true },
    ),
  },

  // ── Indexer settings ──────────────────────────────────────────────────
  /**
   * How often the contract-event indexer polls Soroban for new ledgers, in
   * milliseconds (#1568). Stellar closes a ledger roughly every 5 seconds, so
   * polling faster than that mostly burns RPC quota without new events. Raise
   * it on testnet/staging to cut RPC usage, lower it for local sandboxes.
   * Values below 1 s are rejected because they only multiply RPC load.
   */
  indexerPollIntervalMs: parseNumericEnv(
    'INDEXER_POLL_INTERVAL_MS',
    process.env.INDEXER_POLL_INTERVAL_MS,
    5000,
    { min: 1000, max: 300000, integer: true },
  ),
  indexer: {
    /** Finality margin: ledgers to hold back from tip to avoid reorgs. */
    finalityMargin: parseNumericEnv(
      'INDEXER_FINALITY_MARGIN',
      process.env.INDEXER_FINALITY_MARGIN,
      10,
      { min: 0, max: 1000, integer: true },
    ),
    /** Ledger lag threshold before warning logs are emitted. */
    lagWarnThreshold: parseNumericEnv(
      'INDEXER_LAG_WARN_THRESHOLD',
      process.env.INDEXER_LAG_WARN_THRESHOLD,
      100,
      { min: 1, integer: true },
    ),
    /**
     * Average ledger close time in seconds, used to convert ledger-sequence
     * expiries (e.g. `scout_subscribed.expiry_ledger`) into Unix timestamps
     * (#2033). Stellar closes a ledger roughly every 5 seconds; override with
     * AVERAGE_LEDGER_SECONDS when the network cadence differs.
     */
    averageLedgerSeconds: parseNumericEnv(
      'AVERAGE_LEDGER_SECONDS',
      process.env.AVERAGE_LEDGER_SECONDS,
      5,
      { min: 0.1, max: 60, integer: false },
    ),
  },

  // ── Contract pause state (#2032) ──────────────────────────────────────
  contractPause: {
    /**
     * Seed the `contract_state` table by simulating a read of each configured
     * contract at startup, so a fresh database knows the paused state before
     * any `pause` event arrives. Set CONTRACT_PAUSE_SEED_ON_STARTUP=false to
     * skip the startup RPC reads.
     */
    seedOnStartup: parseBooleanEnv(
      'CONTRACT_PAUSE_SEED_ON_STARTUP',
      process.env.CONTRACT_PAUSE_SEED_ON_STARTUP,
      true,
    ),
    /**
     * Retry-After value (seconds) returned with 503 CONTRACT_PAUSED responses
     * while a contract is paused (#2032).
     */
    retryAfterSeconds: parseNumericEnv(
      'CONTRACT_PAUSED_RETRY_AFTER_SECONDS',
      process.env.CONTRACT_PAUSED_RETRY_AFTER_SECONDS,
      30,
      { min: 0, max: 3600, integer: true },
    ),
  },

  // ── Proxy settings ────────────────────────────────────────────────────
  /** Number of trusted reverse-proxy hops in front of this server (for IP resolution). */
  trustedProxyCount: parseNumericEnv('TRUSTED_PROXY_COUNT', process.env.TRUSTED_PROXY_COUNT, 1, {
    min: 0,
    integer: true,
  }),

  // ── Database query monitoring ─────────────────────────────────────────
  /** Log queries slower than this threshold (ms). */
  slowQueryThresholdMs: parseNumericEnv(
    'SLOW_QUERY_THRESHOLD_MS',
    process.env.SLOW_QUERY_THRESHOLD_MS,
    50,
    { min: 0, integer: true },
  ),

  // ── API documentation visibility (#1834) ──────────────────────────────
  // Shared object from config.apiDocs so runtime overrides are seen everywhere.
  // API_DOCS_HIDE_ADMIN is still validated strictly at startup (below).
  apiDocs: apiDocsConfig,
  // ── Metrics endpoint protection ────────────────────────────────────────
  /**
   * Optional bearer token for /metrics endpoint protection.
   * When set, requests must include Authorization: Bearer <token>.
   * Recommended in production to prevent unauthorized scraping of operational metrics.
   */
  metrics: {
    /** Collection defaults to enabled, matching the old middleware behaviour. */
    enabled: parseBooleanEnv('METRICS_ENABLED', process.env.METRICS_ENABLED, true),
    /** Legacy millisecond histogram remains enabled by default. */
    /** Read live so the toggle takes effect without a restart. */
    get legacyMs(): boolean {
      if ('metrics.legacyMs' in configOverrides)
        return configOverrides['metrics.legacyMs'] as boolean;
      return parseBooleanEnv('METRICS_LEGACY_MS', process.env.METRICS_LEGACY_MS, true);
    },
    set legacyMs(value: boolean) {
      configOverrides['metrics.legacyMs'] = value;
    },
    authToken: process.env.METRICS_AUTH_TOKEN ?? '',
    /**
     * Optional CIDR allowlist for /metrics endpoint.
     * Comma-separated list of IPv4 addresses or CIDR ranges (e.g., "10.0.0.0/8,192.168.1.0/24").
     * When set, requests from outside the CIDRs are rejected with 403.
     * Uses req.socket.remoteAddress (not X-Forwarded-For) since scrapers connect directly.
     */
    allowedCidrs: (() => {
      const raw = process.env.METRICS_ALLOWED_CIDRS;
      if (!raw || raw.trim() === '') return [];
      return raw
        .split(',')
        .map((cidr) => cidr.trim())
        .filter(Boolean);
    })(),
  },

  // ── Circuit breakers (#1564) ──────────────────────────────────────────
  // Thresholds are parsed and validated here so a bad value (`0`, `NaN`,
  // negative) fails at startup instead of leaving a breaker permanently open
  // or permanently passing traffic. Empty keys read these values; the breaker
  // utilities themselves never touch process.env.
  circuitBreaker: {
    /** Generic breaker for outbound calls (Stellar RPC, etc.). */
    default: {
      failureThreshold: parseNumericEnv(
        'CIRCUIT_BREAKER_FAILURE_THRESHOLD',
        process.env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
        5,
        { min: 1, integer: true },
      ),
      resetTimeoutMs: parseNumericEnv(
        'CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
        process.env.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
        30000,
        { min: 1000, integer: true },
      ),
    },
    /** Per-webhook-subscription breaker, keyed by subscription id (#1512). */
    webhook: {
      failureThreshold: parseNumericEnv(
        'WEBHOOK_BREAKER_FAILURE_THRESHOLD',
        process.env.WEBHOOK_BREAKER_FAILURE_THRESHOLD,
        5,
        { min: 1, integer: true },
      ),
      resetTimeoutMs: parseNumericEnv(
        'WEBHOOK_BREAKER_RESET_TIMEOUT_MS',
        process.env.WEBHOOK_BREAKER_RESET_TIMEOUT_MS,
        60000,
        { min: 1000, integer: true },
      ),
    },
    /** IPFS / Pinata pinning breaker (often tuned tighter than the generic one). */
    ipfs: {
      failureThreshold: parseNumericEnv(
        'IPFS_BREAKER_FAILURE_THRESHOLD',
        process.env.IPFS_BREAKER_FAILURE_THRESHOLD,
        5,
        { min: 1, integer: true },
      ),
      resetTimeoutMs: parseNumericEnv(
        'IPFS_BREAKER_RESET_TIMEOUT_MS',
        process.env.IPFS_BREAKER_RESET_TIMEOUT_MS,
        30000,
        { min: 1000, integer: true },
      ),
    },
  },

  // ── Database migration validation (#1318) ─────────────────────────────
  /** Migration checksum policy: "strict" fails startup on mismatch (prod), "warn" logs and continues (dev). */
  migrationChecksumMode: (() => {
    const mode = (process.env.MIGRATION_CHECKSUM_MODE ?? '').toLowerCase();
    const valid = ['strict', 'warn'] as const;
    const validStr = valid as readonly string[];
    if (mode && !validStr.includes(mode)) {
      throw new Error(
        `Invalid MIGRATION_CHECKSUM_MODE="${mode}". Must be one of: ${valid.join(', ')}`,
      );
    }
    // Default: strict in production, warn in dev/staging/test
    if (mode) return mode as (typeof valid)[number];
    return nodeEnv === 'production' ? 'strict' : 'warn';
  })(),

  // ── Rate limiter failure policy (#1320) ────────────────────────────────
  /**
   * When the rate limiter's store (Redis) fails, what to do:
   * - 'open': allow requests (fail-open, availability over security)
   * - 'closed': reject with 503 (fail-closed, security over availability)
   * - 'local': fall back to per-instance in-memory counters (hybrid)
   * Default: 'open' for general routes, 'closed' for auth endpoints.
   */
  rateLimitErrorPolicy: (() => {
    const policy = (process.env.RATE_LIMIT_ERROR_POLICY ?? '').toLowerCase();
    const valid = ['open', 'closed', 'local'] as const;
    const validStr = valid as readonly string[];
    if (policy && !validStr.includes(policy)) {
      throw new Error(
        `Invalid RATE_LIMIT_ERROR_POLICY="${policy}". Must be one of: ${valid.join(', ')}`,
      );
    }
    return policy as (typeof valid)[number] | '';
  })(),

  authRateLimitErrorPolicy: (() => {
    const policy = (process.env.AUTH_RATE_LIMIT_ERROR_POLICY ?? '').toLowerCase();
    const valid = ['open', 'closed', 'local'] as const;
    const validStr = valid as readonly string[];
    if (policy && !validStr.includes(policy)) {
      throw new Error(
        `Invalid AUTH_RATE_LIMIT_ERROR_POLICY="${policy}". Must be one of: ${valid.join(', ')}`,
      );
    }
    // Auth endpoints default to more restrictive: closed in production, local elsewhere
    if (policy) return policy as (typeof valid)[number];
    return nodeEnv === 'production' ? 'closed' : 'local';
  })(),

  graphql: {
    /**
     * Maximum number of simultaneous Soroban RPC calls the MilestonesLoader
     * may issue within a single DataLoader batch. Without a cap, a
     * `players(pageSize: 100) { milestones }` query fires 100 concurrent RPC
     * calls. Default: 8. Minimum: 1.
     */
    get milestoneLoaderConcurrency(): number {
      if ('graphql.milestoneLoaderConcurrency' in configOverrides)
        return configOverrides['graphql.milestoneLoaderConcurrency'] as number;
      // Read live so the cap can be tuned without a restart (validated at startup too).
      return parseNumericEnv(
        'MILESTONE_LOADER_CONCURRENCY',
        process.env.MILESTONE_LOADER_CONCURRENCY,
        8,
        { min: 1, integer: true },
      );
    },
    set milestoneLoaderConcurrency(value: number) {
      configOverrides['graphql.milestoneLoaderConcurrency'] = value;
    },
  },

  /** Only accept registered persisted GraphQL operations (GRAPHQL_PERSISTED_ONLY=true). */
  graphqlPersistedOnly: process.env.GRAPHQL_PERSISTED_ONLY === 'true',

  /** Shut down on an unhandled promise rejection (EXIT_ON_UNHANDLED_REJECTION=true). */
  exitOnUnhandledRejection: process.env.EXIT_ON_UNHANDLED_REJECTION === 'true',

  /**
   * Web authentication domain for SEP-10 web_auth_domain operation.
   * When set, the SEP-10 challenge will include a server-sourced manageData
   * operation with name 'web_auth_domain' and value set to this domain.
   * This is optional per SEP-10 and is used for web-based authentication flows.
   * See docs/auth.md for details.
   */
  webAuthDomain: process.env.WEB_AUTH_DOMAIN ?? '',

  /**
   * SEP-10 client_domain support (#1514).
   * When true, POST /auth/token rejects challenges that were not issued with a
   * verified `client_domain` (i.e. not co-signed by a wallet's SIGNING_KEY).
   */
  sep10ClientDomainRequired: (() => {
    const raw = process.env.SEP10_CLIENT_DOMAIN_REQUIRED ?? 'false';
    if (!['true', 'false'].includes(raw))
      throw new Error('SEP10_CLIENT_DOMAIN_REQUIRED must be true or false');
    return raw === 'true';
  })(),

  /**
   * Optional comma-separated list of wallet domains allowed as SEP-10
   * `client_domain`. Empty = any syntactically valid public hostname.
   */
  sep10ClientDomainAllowlist: (() => {
    const domains = (process.env.SEP10_CLIENT_DOMAIN_ALLOWLIST ?? '')
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    for (const d of domains) {
      if (!SEP10_CLIENT_DOMAIN_PATTERN.test(d)) {
        throw new Error(`SEP10_CLIENT_DOMAIN_ALLOWLIST contains an invalid hostname: "${d}"`);
      }
    }
    return domains;
  })(),

  retention: (() => {
    const enabledRaw = process.env.RETENTION_ENABLED ?? 'false';
    if (!['true', 'false'].includes(enabledRaw))
      throw new Error('RETENTION_ENABLED must be true or false');
    const policies = parseRetentionPolicies(process.env.RETENTION_POLICIES);
    const checkpointKey = process.env.RETENTION_CHECKPOINT_KEY ?? '';
    if (checkpointKey && !/^[a-fA-F0-9]{64}$/.test(checkpointKey))
      throw new Error('RETENTION_CHECKPOINT_KEY must be 32 bytes in hex');
    if (enabledRaw === 'true' && policies.some((p) => p.table === 'audit_log') && !checkpointKey) {
      throw new Error('Audit retention requires RETENTION_CHECKPOINT_KEY');
    }
    // #2026: the `events` table is the only durable copy of chain history and
    // several features derive state from it (e.g. contract_role_memberships).
    // Deleting authoritative event types is refused unless explicitly allowed.
    const allowEventDeleteRaw = process.env.RETENTION_ALLOW_EVENT_DELETE ?? 'false';
    if (!['true', 'false'].includes(allowEventDeleteRaw))
      throw new Error('RETENTION_ALLOW_EVENT_DELETE must be true or false');
    const allowEventDelete = allowEventDeleteRaw === 'true';
    if (enabledRaw === 'true' && !allowEventDelete) {
      const unsafeEventPolicy = policies.find(
        (p) => p.table === 'events' && p.strategy === 'delete',
      );
      if (unsafeEventPolicy) {
        throw new Error(
          'Unsafe retention policy: deleting from the "events" table removes authoritative ' +
            'chain history that derived state (e.g. contract_role_memberships) depends on. ' +
            'Use strategy "archive-with-checkpoint" for events, or set ' +
            'RETENTION_ALLOW_EVENT_DELETE=true to explicitly accept the data loss.',
        );
      }
    }
    return {
      enabled: enabledRaw === 'true',
      policies,
      checkpointKey,
      allowEventDelete,
      batchSize: parseNumericEnv('RETENTION_BATCH_SIZE', process.env.RETENTION_BATCH_SIZE, 1000, {
        min: 1,
        max: 1000,
        integer: true,
      }),
      pauseMs: parseNumericEnv('RETENTION_PAUSE_MS', process.env.RETENTION_PAUSE_MS, 100, {
        min: 1,
        max: 60000,
        integer: true,
      }),
      intervalMs: parseNumericEnv(
        'RETENTION_INTERVAL_MS',
        process.env.RETENTION_INTERVAL_MS,
        86400000,
        { min: 1000, integer: true },
      ),
      maxBatches: parseNumericEnv('RETENTION_MAX_BATCHES', process.env.RETENTION_MAX_BATCHES, 100, {
        min: 1,
        max: 10000,
        integer: true,
      }),
      archiveDir: path.resolve(process.env.RETENTION_ARCHIVE_DIR ?? './data/audit-archives'),
      exportDir: path.resolve(process.env.DATA_EXPORT_ARCHIVE_DIR ?? './data/exports'),
    };
  })(),

  /**
   * Per-dependency readiness criticality configuration (#1317).
   * Only failures in critical dependencies cause the /ready endpoint to return 503.
   * Non-critical failures show as degraded in the response body and metrics
   * while keeping HTTP 200.
   *
   * READINESS_CRITICAL — Comma-separated list of critical dependencies.
   * Valid dependency names: db, ipfs, stellar, indexer
   * Default: 'db,stellar' (core dependencies that make reads fail)
   *
   * When a dependency fails:
   * - Critical: /ready returns 503 (pod removed from Service)
   * - Non-critical: /ready returns 200 with degraded status (pod stays in Service)
   *
   * Example:
   *   READINESS_CRITICAL=db,stellar         # Only db and stellar are critical
   *   READINESS_CRITICAL=db,stellar,indexer # Include indexer as critical
   *   READINESS_CRITICAL=db                 # Only db is critical
   */
  // ── Soroban RPC startup validation (#1824) ────────────────────────────────
  // These knobs control the passphrase-mismatch and protocol-version checks
  // that run at startup and in /health/dependencies.
  sorobanRpc: {
    /**
     * Minimum protocol version the RPC node must report (getNetwork).
     * A node below this version may lack methods the backend depends on.
     * Default: 20 (the protocol version at which Soroban became stable on mainnet).
     */
    minProtocolVersion: parseNumericEnv(
      'SOROBAN_RPC_MIN_PROTOCOL_VERSION',
      process.env.SOROBAN_RPC_MIN_PROTOCOL_VERSION,
      20,
      { min: 1, integer: true },
    ),
    /**
     * When true, a protocol-version mismatch is a hard failure (not just a
     * warning) in production. Set SOROBAN_RPC_STRICT_PROTOCOL=true to enable.
     */
    strictProtocolVersion: process.env.SOROBAN_RPC_STRICT_PROTOCOL === 'true',
    /**
     * Milliseconds without a new ledger sequence before the RPC is marked
     * "degraded" in /health/dependencies. Default: 60 s.
     */
    ledgerStuckMs: parseNumericEnv(
      'SOROBAN_RPC_LEDGER_STUCK_MS',
      process.env.SOROBAN_RPC_LEDGER_STUCK_MS,
      60_000,
      { min: 1000, integer: true },
    ),
  },

  // ── Auth failure lockout (#1830) ───────────────────────────────────────────
  // Moved from src/middleware/authFailureLockout.ts so that bad values fail
  // at startup (via parseNumericEnv) rather than silently falling back, and so
  // tests can override through config mocks instead of jest.isolateModules.
  //
  // Relationship: baseMs <= maxMs is validated post-build below.
  authLockout: {
    /** Consecutive failures before the account is locked out. */
    threshold: parseNumericEnv('AUTH_FAIL_THRESHOLD', process.env.AUTH_FAIL_THRESHOLD, 5, {
      min: 1,
      integer: true,
    }),
    /** Sliding window in which failures are counted (ms). */
    windowMs: parseNumericEnv(
      'AUTH_FAIL_WINDOW_MS',
      process.env.AUTH_FAIL_WINDOW_MS,
      15 * 60 * 1000,
      { min: 1, integer: true },
    ),
    /** First lockout duration (ms); doubles with each additional failure. */
    baseMs: parseNumericEnv('AUTH_LOCKOUT_BASE_MS', process.env.AUTH_LOCKOUT_BASE_MS, 30_000, {
      min: 1,
      integer: true,
    }),
    /** Maximum lockout duration (ms). */
    maxMs: parseNumericEnv('AUTH_LOCKOUT_MAX_MS', process.env.AUTH_LOCKOUT_MAX_MS, 15 * 60 * 1000, {
      min: 1,
      integer: true,
    }),
  },

  readinessCriticalDependencies: (() => {
    const raw = process.env.READINESS_CRITICAL ?? 'db,stellar';
    const deps = raw
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter((d) => d);
    const valid = new Set(['db', 'ipfs', 'stellar', 'indexer']);

    for (const dep of deps) {
      if (!valid.has(dep)) {
        throw new Error(
          `Invalid READINESS_CRITICAL value: "${dep}" is not a valid dependency. ` +
            `Valid dependencies are: ${Array.from(valid).join(', ')}.`,
        );
      }
    }

    return new Set(deps);
  })(),
};

// ── Post-config validation ────────────────────────────────────────────────────

// Validate auth-lockout: baseMs must be <= maxMs
if (config.authLockout.baseMs > config.authLockout.maxMs) {
  throw new Error(
    `Invalid auth-lockout config: AUTH_LOCKOUT_BASE_MS (${config.authLockout.baseMs}) ` +
      `must be less than or equal to AUTH_LOCKOUT_MAX_MS (${config.authLockout.maxMs}).`,
  );
}

// Validate shutdown configuration: prestopDelayMs must be less than timeoutMs
if (config.shutdown.prestopDelayMs >= config.shutdown.timeoutMs) {
  throw new Error(
    `Invalid shutdown config: SHUTDOWN_PRESTOP_DELAY_MS (${config.shutdown.prestopDelayMs}) ` +
      `must be less than SHUTDOWN_TIMEOUT_MS (${config.shutdown.timeoutMs}). ` +
      `The pre-stop delay must leave time for the actual shutdown sequence.`,
  );
}

// Validate webhook retry policy (#1859): the backoff cap must not be below the base delay
if (config.webhook.retryMaxDelayMs < config.webhook.retryBaseDelayMs) {
  throw new Error(
    `Invalid webhook retry config: WEBHOOK_RETRY_MAX_DELAY_MS (${config.webhook.retryMaxDelayMs}) ` +
      `must be greater than or equal to WEBHOOK_RETRY_BASE_DELAY_MS (${config.webhook.retryBaseDelayMs}).`,
  );
}

// Validate replica probe config (#2044): the staleness window must be at least
// one probe interval, otherwise healthy replicas would flap to stale between probes.
if (config.databaseReplicaStalenessMs < config.databaseReplicaProbeIntervalMs) {
  throw new Error(
    `Invalid replica probe config: DATABASE_REPLICA_STALENESS_MS (${config.databaseReplicaStalenessMs}) ` +
      `must be greater than or equal to DATABASE_REPLICA_PROBE_INTERVAL_MS (${config.databaseReplicaProbeIntervalMs}).`,
  );
}
// Validate Soroban submission backoff config (#2024): caps must not be below bases.
if (config.sorobanSubmission.backoffCapMs < config.sorobanSubmission.backoffBaseMs) {
  throw new Error(
    `Invalid Soroban submission config: SOROBAN_RESUBMIT_BACKOFF_CAP_MS (${config.sorobanSubmission.backoffCapMs}) ` +
      `must be greater than or equal to SOROBAN_RESUBMIT_BACKOFF_BASE_MS (${config.sorobanSubmission.backoffBaseMs}).`,
  );
}
if (config.sorobanSubmission.pollBackoffCapMs < config.sorobanSubmission.pollBackoffBaseMs) {
  throw new Error(
    `Invalid Soroban submission config: SOROBAN_POLL_BACKOFF_CAP_MS (${config.sorobanSubmission.pollBackoffCapMs}) ` +
      `must be greater than or equal to SOROBAN_POLL_BACKOFF_BASE_MS (${config.sorobanSubmission.pollBackoffBaseMs}).`,
  );
}

export default config;
export { config };

// ── Metrics protection warning ────────────────────────────────────────────
//
// Warn at startup if /metrics is exposed without protection in production.
if (nodeEnv === 'production' || nodeEnv === 'staging') {
  if (!config.metrics.authToken && config.metrics.allowedCidrs.length === 0) {
    console.warn(
      '[config] WARNING: /metrics endpoint is exposed without protection (METRICS_AUTH_TOKEN or METRICS_ALLOWED_CIDRS not set). ' +
        'This exposes operational and business signals to any internet client. ' +
        'Set METRICS_AUTH_TOKEN or METRICS_ALLOWED_CIDRS to restrict access.',
    );
  }
}

// Validate the HTTP server timeout relationship (#1593): Node requires
// headersTimeout > keepAliveTimeout, otherwise keep-alive sockets can be
// closed while headers are still in flight.
if (config.http.headersTimeoutMs <= config.http.keepAliveTimeoutMs) {
  throw new Error(
    `HTTP_HEADERS_TIMEOUT_MS (${config.http.headersTimeoutMs}) must be greater than ` +
      `HTTP_KEEP_ALIVE_TIMEOUT_MS (${config.http.keepAliveTimeoutMs})`,
  );
}

export function isProduction(): boolean {
  return config.nodeEnv === 'production';
}
export function isStaging(): boolean {
  return config.nodeEnv === 'staging';
}
export function isDevelopment(): boolean {
  return config.nodeEnv === 'development';
}

/** Route prefix constants for API versioning */
export const API_PREFIX = process.env.API_PREFIX ?? '/api';
export const API_V1_PREFIX = process.env.API_V1_PREFIX ?? '/api/v1';
export const API_V2_PREFIX = process.env.API_V2_PREFIX ?? '/api/v2';
