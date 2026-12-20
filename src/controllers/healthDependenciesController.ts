import { Request, Response } from 'express';
import config from '../config';
import { getDriver } from '../db';
import { getRedisClient } from '../services/redis';
import { server } from '../services/stellar';
import { logger } from '../utils/logger';
import { httpGet, httpHead, HttpClientError } from '../utils/httpClient';
import { probeSorobanRpcCheck } from '../services/sorobanRpcCheck';
import { getContractPausedStates } from '../services/contractState';

export interface DependencyHealth {
  endpoint: string;
  version: string | null;
  status: 'ok' | 'error' | 'disabled';
  latencyMs: number | null;
  error?: string;
}

export interface ContractPausedState {
  contractId: string;
  paused: boolean;
  changedLedger: number | null;
  changedAt: string | null;
}

export interface HealthDependenciesResponse {
  status: 'ok' | 'degraded';
  dependencies: {
    stellar: DependencyHealth;
    horizon: DependencyHealth;
    ipfs: DependencyHealth;
    redis: DependencyHealth;
    db: DependencyHealth;
    sorobanRpc: DependencyHealth & {
      checks?: { passphrase: string; protocolVersion: string; ledgerLiveness: string };
    };
  };
  contracts: {
    paused: ContractPausedState[];
    anyPaused: boolean;
  };
}

/**
 * Sanitize URLs to strip usernames and passwords before exposing in health endpoints.
 */
export function sanitizeEndpointUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    if (parsed.username) {
      parsed.username = '***';
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/:\/\/[^@]+@/, '://***@');
  }
}

/**
 * Probe Database (PostgreSQL or SQLite) version and round-trip latency.
 */
export async function probeDbDependency(): Promise<DependencyHealth> {
  const isPostgres = config.dbDriver === 'postgres';
  const rawEndpoint = isPostgres ? config.databaseUrl || 'postgres' : config.dbPath || 'sqlite';
  const endpoint = sanitizeEndpointUrl(rawEndpoint);
  const start = Date.now();

  try {
    const driver = getDriver();
    let versionStr = 'unknown';
    if (isPostgres) {
      const row = await driver.get<{ version: string }>('SELECT version() as version');
      versionStr = row?.version ?? 'unknown';
    } else {
      const row = await driver.get<{ version: string }>('SELECT sqlite_version() as version');
      versionStr = row?.version ? `SQLite ${row.version}` : 'unknown';
    }
    const latencyMs = Math.max(0, Date.now() - start);
    return { endpoint, version: versionStr, status: 'ok', latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe Redis server version and round-trip latency via INFO server.
 */
export async function probeRedisDependency(): Promise<DependencyHealth> {
  if (!config.redisUrl) {
    return {
      endpoint: 'none',
      version: null,
      status: 'disabled',
      latencyMs: null,
    };
  }

  const endpoint = sanitizeEndpointUrl(config.redisUrl);
  const redis = getRedisClient();
  if (!redis) {
    return {
      endpoint,
      version: null,
      status: 'disabled',
      latencyMs: null,
    };
  }

  const start = Date.now();
  try {
    const info = await redis.info('server');
    const match = info.match(/redis_version:(.+)\r?\n/);
    const versionStr = match ? match[1].trim() : 'ok';
    const latencyMs = Math.max(0, Date.now() - start);
    return { endpoint, version: versionStr, status: 'ok', latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe Stellar RPC reachability, network version/handshake, and round-trip latency.
 */
export async function probeStellarRpcDependency(): Promise<DependencyHealth> {
  const endpoint = sanitizeEndpointUrl(config.sorobanRpcUrl);
  if (!config.stellarHealthCheckEnabled) {
    return {
      endpoint,
      version: null,
      status: 'disabled',
      latencyMs: null,
    };
  }

  const start = Date.now();
  try {
    let versionStr = 'healthy';
    const networkProbe = server as unknown as {
      getNetwork?: () => Promise<{ protocolVersion?: number; passphrase?: string }>;
    };
    if (typeof networkProbe.getNetwork === 'function') {
      try {
        const net = await networkProbe.getNetwork();
        if (net?.protocolVersion !== undefined) {
          versionStr = `healthy (protocol ${net.protocolVersion})`;
        } else if (net?.passphrase) {
          versionStr = `healthy (${net.passphrase})`;
        }
      } catch {
        await server.getLatestLedger();
      }
    } else {
      await server.getLatestLedger();
    }
    const latencyMs = Math.max(0, Date.now() - start);
    return { endpoint, version: versionStr, status: 'ok', latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe the Soroban RPC node: passphrase match, protocol version, ledger liveness (#1824).
 */
export async function probeSorobanRpcNetworkDependency(): Promise<
  DependencyHealth & {
    checks?: { passphrase: string; protocolVersion: string; ledgerLiveness: string };
  }
> {
  const endpoint = config.sorobanRpcUrl;
  if (!config.stellarHealthCheckEnabled) {
    return { endpoint, version: null, status: 'disabled', latencyMs: null };
  }
  const start = Date.now();
  try {
    const result = await probeSorobanRpcCheck();
    const latencyMs = Math.max(0, Date.now() - start);
    const status = result.overall === 'ok' ? 'ok' : 'error';
    const version = result.passphraseDetail || null;
    return {
      endpoint,
      version,
      status,
      latencyMs,
      ...(result.overall !== 'ok'
        ? {
            error:
              result.passphraseDetail ||
              result.protocolVersionDetail ||
              result.ledgerLivenessDetail,
          }
        : {}),
      checks: {
        passphrase: `${result.passphrase}: ${result.passphraseDetail}`,
        protocolVersion: `${result.protocolVersion}: ${result.protocolVersionDetail}`,
        ledgerLiveness: `${result.ledgerLiveness}: ${result.ledgerLivenessDetail}`,
      },
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe Stellar Horizon reachability, version info, and round-trip latency.
 */
export async function probeHorizonDependency(): Promise<DependencyHealth> {
  const endpoint = sanitizeEndpointUrl(config.horizonUrl);
  const start = Date.now();
  try {
    const body = await httpGet(config.horizonUrl, { timeoutMs: 5000 });
    const data = body ? JSON.parse(body) : {};
    const versionStr =
      data.horizon_version ?? data.stellar_core_version ?? data.version ?? 'healthy';
    const latencyMs = Math.max(0, Date.now() - start);
    return { endpoint, version: versionStr, status: 'ok', latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probe IPFS Gateway reachability via HEAD request and record round-trip latency.
 */
export async function probeIpfsDependency(): Promise<DependencyHealth> {
  const endpoint = sanitizeEndpointUrl(config.pinata?.gateway || 'https://gateway.pinata.cloud');
  const start = Date.now();
  try {
    const response = await httpHead(config.pinata.gateway || 'https://gateway.pinata.cloud', {
      timeoutMs: 5000,
    });
    const serverHeader = response.headers.get('server');
    const versionStr = serverHeader ? String(serverHeader) : `HTTP ${response.status}`;
    const latencyMs = Math.max(0, Date.now() - start);
    return { endpoint, version: versionStr, status: 'ok', latencyMs };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - start);
    return {
      endpoint,
      version: null,
      status: 'error',
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Operator-facing endpoint reporting version and latency per downstream dependency.
 * Gated behind admin authentication.
 */
export async function getHealthDependencies(_req: Request, res: Response): Promise<void> {
  try {
    const [db, redis, stellar, horizon, ipfs, sorobanRpc] = await Promise.all([
      probeDbDependency(),
      probeRedisDependency(),
      probeStellarRpcDependency(),
      probeHorizonDependency(),
      probeIpfsDependency(),
      probeSorobanRpcNetworkDependency(),
    ]);

    const dependencies = {
      stellar,
      horizon,
      ipfs,
      redis,
      db,
      sorobanRpc,
    };

    let pausedContracts: ContractPausedState[] = [];
    try {
      const states = await getContractPausedStates();
      pausedContracts = states
        .filter((state) => state.paused)
        .map((state) => ({
          contractId: state.contractId,
          paused: state.paused,
          changedLedger: state.changedLedger ?? null,
          changedAt: state.changedAt ?? null,
        }));
    } catch (err) {
      logger.warn('[health] Failed to read contract paused state:', err);
    }

    const hasError = Object.values(dependencies).some((dep) => dep.status === 'error');
    const overallStatus = hasError ? 'degraded' : 'ok';

    if (res.headersSent) return;
    res.json({
      status: overallStatus,
      dependencies,
      contracts: {
        paused: pausedContracts,
        anyPaused: pausedContracts.length > 0,
      },
    });
  } catch (err) {
    logger.error('[health] Failed to collect dependencies health:', err);
    if (res.headersSent) return;
    res.status(500).json({
      status: 'error',
      message: 'Failed to retrieve dependency health',
    });
  }
}
