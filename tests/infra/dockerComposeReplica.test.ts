/**
 * Structural tests for the opt-in PostgreSQL streaming read-replica Docker
 * Compose profile (`--profile replica`, #2076).
 *
 * Ensures:
 *  - The default compose profile (`backend`, `redis`, `stellar`, `postgres`) is
 *    unchanged (no `profiles` added to default services).
 *  - `postgres-primary`, `postgres-replica`, and `backend-replica` are scoped
 *    exclusively to `profiles: ['replica']`.
 *  - Primary enables `wal_level=replica`, mounts the replication init script,
 *    and exposes a healthcheck.
 *  - Replica depends on a healthy primary, bootstraps via `pg_basebackup`, and
 *    healthchecks standby mode (`pg_is_in_recovery()`).
 *  - `backend-replica` wires `DB_DRIVER=postgres`, `DATABASE_URL` -> primary,
 *    `DATABASE_READ_URLS` -> replica, and waits on both DB healthchecks.
 *  - No host port collisions exist between default and `replica` services.
 *  - Helper shell scripts exist and pass `bash -n` / `sh -n` syntax checks.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import yaml from 'js-yaml';

const REPO_ROOT = path.resolve(__dirname, '../..');
const COMPOSE_PATH = path.join(REPO_ROOT, 'docker-compose.yml');

interface ComposeService {
  profiles?: string[];
  command?: string[] | string;
  entrypoint?: string[] | string;
  environment?: Record<string, string>;
  ports?: string[];
  volumes?: string[];
  depends_on?: string[] | Record<string, { condition?: string }>;
  healthcheck?: { test?: string[] | string };
}

interface ComposeFile {
  services: Record<string, ComposeService>;
  volumes?: Record<string, unknown>;
}

describe('docker-compose replica profile (#2076)', () => {
  const compose = yaml.load(fs.readFileSync(COMPOSE_PATH, 'utf8')) as ComposeFile;

  it('keeps the default compose profile unchanged', () => {
    for (const defaultSvc of ['backend', 'redis', 'stellar', 'postgres']) {
      expect(compose.services[defaultSvc]).toBeDefined();
      expect(compose.services[defaultSvc].profiles).toBeUndefined();
    }
    expect(compose.services.backend.environment?.DB_DRIVER).toBeUndefined();
  });

  it('defines postgres-primary, postgres-replica, and backend-replica under profiles: ["replica"]', () => {
    for (const svc of ['postgres-primary', 'postgres-replica', 'backend-replica']) {
      expect(compose.services[svc]).toBeDefined();
      expect(compose.services[svc].profiles).toEqual(['replica']);
    }
  });

  it('configures postgres-primary for physical streaming replication with healthcheck', () => {
    const primary = compose.services['postgres-primary'];
    const cmd = Array.isArray(primary.command)
      ? primary.command.join(' ')
      : String(primary.command ?? '');
    expect(cmd).toContain('wal_level=replica');
    expect(cmd).toContain('max_wal_senders');
    expect(cmd).toContain('hot_standby=on');
    expect(primary.volumes?.some((v) => v.includes('primary-init.sh'))).toBe(true);
    expect(primary.healthcheck?.test).toBeDefined();
  });

  it('configures postgres-replica with pg_basebackup entrypoint, primary dependency, and standby healthcheck', () => {
    const replica = compose.services['postgres-replica'];
    const deps = replica.depends_on as Record<string, { condition?: string }>;
    expect(deps['postgres-primary']?.condition).toBe('service_healthy');
    expect(replica.volumes?.some((v) => v.includes('replica-entrypoint.sh'))).toBe(true);
    const healthTest = Array.isArray(replica.healthcheck?.test)
      ? replica.healthcheck!.test.join(' ')
      : String(replica.healthcheck?.test ?? '');
    expect(healthTest).toContain('pg_is_in_recovery()');
  });

  it('wires backend-replica to primary and replica URLs and waits for both healthchecks', () => {
    const backend = compose.services['backend-replica'];
    expect(backend.environment?.DB_DRIVER).toBe('postgres');
    expect(backend.environment?.DATABASE_URL).toContain('postgres-primary:5432');
    expect(backend.environment?.DATABASE_READ_URLS).toContain('postgres-replica:5432');
    const deps = backend.depends_on as Record<string, { condition?: string }>;
    expect(deps['postgres-primary']?.condition).toBe('service_healthy');
    expect(deps['postgres-replica']?.condition).toBe('service_healthy');
    expect(backend.healthcheck?.test).toBeDefined();
  });

  it('avoids default host port collisions when running `docker compose --profile replica up`', () => {
    const extractDefaultHostPort = (portSpec: string): string => {
      const hostPart = portSpec.split(':')[0];
      const match = /:-(\d+)\}/.exec(hostPart);
      return match ? match[1] : hostPart;
    };

    const hostPorts: string[] = [];
    for (const svc of Object.values(compose.services)) {
      for (const p of svc.ports ?? []) {
        hostPorts.push(extractDefaultHostPort(p));
      }
    }
    expect(new Set(hostPorts).size).toBe(hostPorts.length);
  });

  it('ships syntactically valid replication init, replica bootstrap, and lag-simulation scripts', () => {
    const primaryInit = path.join(REPO_ROOT, 'docker', 'postgres-replica', 'primary-init.sh');
    const replicaEntry = path.join(
      REPO_ROOT,
      'docker',
      'postgres-replica',
      'replica-entrypoint.sh',
    );
    const lagScript = path.join(REPO_ROOT, 'scripts', 'simulate-replica-lag.sh');

    expect(fs.existsSync(primaryInit)).toBe(true);
    expect(fs.existsSync(replicaEntry)).toBe(true);
    expect(fs.existsSync(lagScript)).toBe(true);

    expect(fs.readFileSync(primaryInit, 'utf8')).toContain('pg_hba.conf');
    expect(fs.readFileSync(replicaEntry, 'utf8')).toContain('pg_basebackup');
    expect(fs.readFileSync(lagScript, 'utf8')).toContain('pg_wal_replay_pause()');
    expect(fs.readFileSync(lagScript, 'utf8')).toContain('pg_wal_replay_resume()');

    execFileSync('bash', ['-n', primaryInit]);
    execFileSync('sh', ['-n', replicaEntry]);
    execFileSync('bash', ['-n', lagScript]);
  });
});
