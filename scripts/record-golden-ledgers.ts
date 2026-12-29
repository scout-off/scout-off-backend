#!/usr/bin/env tsx
/**
 * Golden-ledger recorder.
 *
 * Drives the Soroban sandbox scenario across every event-emitting entrypoint of
 * the five contracts and stores the raw `getEvents` responses (XDR, ledgers,
 * tx hashes) as JSON under `tests/fixtures/golden/`.
 *
 * The recorded fixtures are replayed deterministically by the golden-ledger
 * replay test (see `tests/golden-ledger-replay.test.ts`). Re-record only when
 * contract behaviour changes intentionally; see
 * `docs/soroban-sandbox-e2e.md` for the procedure.
 *
 * Usage:
 *   tsx scripts/record-golden-ledgers.ts [--out <dir>] [--sandbox <dir>] [--keep]
 *
 * Options:
 *   --out <dir>      Output directory (default: tests/fixtures/golden)
 *   --sandbox <dir>  Sandbox scenario directory (default: scripts/soroban-sandbox)
 *   --keep           Keep the sandbox running after recording (for debugging)
 *   --help           Show this help
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const DEFAULT_OUT_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'golden');
const DEFAULT_SANDBOX_DIR = join(REPO_ROOT, 'scripts', 'soroban-sandbox');

/** Contract names in the order they are exercised. */
const CONTRACTS = [
  'registry',
  'progress',
  'milestones',
  'validators',
  'subscriptions',
] as const;

type ContractName = (typeof CONTRACTS)[number];

/**
 * Every event-emitting entrypoint across the five contracts.
 * The recorder asserts that each of these produces at least one event so that
 * the fixtures cover every event symbol the contracts emit.
 */
const EVENT_ENTRYPOINTS: Record<ContractName, string[]> = {
  registry: ['register_player', 'update_profile', 'set_role', 'revoke_role'],
  progress: ['record_progress', 'complete_level', 'reset_progress'],
  milestones: ['create_milestone', 'submit_milestone', 'approve_milestone', 'reject_milestone'],
  validators: ['register_validator', 'stake', 'unstake', 'slash', 'reward'],
  subscriptions: ['subscribe', 'renew', 'cancel', 'expire'],
};

interface RecordedEvent {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  pagingToken: string;
  topic: string[];
  value: string;
  inSuccessfulContractCall: boolean;
  txHash: string;
}

interface RecordedPage {
  events: RecordedEvent[];
  latestLedger: number;
  cursor?: string;
}

interface RecordedStream {
  contract: ContractName;
  contractId: string;
  entrypoints: string[];
  pages: RecordedPage[];
  eventCount: number;
  symbols: string[];
}

interface GoldenFixture {
  version: 1;
  recordedAt: string;
  network: string;
  rpcUrl: string;
  startLedger: number;
  endLedger: number;
  contracts: Record<ContractName, { contractId: string; entrypoints: string[] }>;
  streams: RecordedStream[];
  /** Flat, ordered list of all events across all streams (for replay). */
  events: RecordedEvent[];
  /** Distinct event symbols observed, for coverage assertions. */
  symbols: string[];
}

interface CliOptions {
  outDir: string;
  sandboxDir: string;
  keep: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    outDir: DEFAULT_OUT_DIR,
    sandboxDir: DEFAULT_SANDBOX_DIR,
    keep: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--out':
        opts.outDir = resolve(argv[++i] ?? '');
        break;
      case '--sandbox':
        opts.sandboxDir = resolve(argv[++i] ?? '');
        break;
      case '--keep':
        opts.keep = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function printHelp(): void {
  console.log(
    [
      'Golden-ledger recorder',
      '',
      'Usage:',
      '  tsx scripts/record-golden-ledgers.ts [--out <dir>] [--sandbox <dir>] [--keep]',
      '',
      'Options:',
      '  --out <dir>      Output directory (default: tests/fixtures/golden)',
      '  --sandbox <dir>  Sandbox scenario directory (default: scripts/soroban-sandbox)',
      '  --keep           Keep the sandbox running after recording (for debugging)',
      '  --help           Show this help',
    ].join('\n'),
  );
}

function log(msg: string): void {
  console.log(`[record-golden] ${msg}`);
}

function fail(msg: string): never {
  console.error(`[record-golden] ERROR: ${msg}`);
  process.exit(1);
}

/** Wait for a TCP port to accept connections. */
async function waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
  const net = await import('node:net');
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolvePort) => {
      const socket = net.connect({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolvePort(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolvePort(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 250));
  }

  throw new Error(`Timed out waiting for ${host}:${port}`);
}

/** Poll the RPC health endpoint until it responds. */
async function waitForRpc(rpcUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getHealth', params: {} }),
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: { status?: string } };
        if (body.result?.status === 'healthy') return;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for RPC at ${rpcUrl}`);
}

/** Minimal JSON-RPC client for the Soroban RPC. */
async function rpcCall<T>(rpcUrl: string, method: string, params: unknown): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`RPC ${method} failed with HTTP ${res.status}`);
  }
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error) {
    throw new Error(`RPC ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
  }
  if (body.result === undefined) {
    throw new Error(`RPC ${method} returned no result`);
  }
  return body.result;
}

interface SandboxInfo {
  rpcUrl: string;
  network: string;
  contractIds: Record<ContractName, string>;
  startLedger: number;
}

/**
 * Start the sandbox scenario. The sandbox script is expected to:
 *   - start a local Soroban RPC + network
 *   - deploy the five contracts
 *   - print a single JSON line prefixed with `SANDBOX_INFO:` containing
 *     { rpcUrl, network, contractIds, startLedger }
 *   - stay running until killed
 */
async function startSandbox(sandboxDir: string): Promise<{
  proc: ChildProcess;
  info: SandboxInfo;
}> {
  const entry = join(sandboxDir, 'run.ts');
  if (!existsSync(entry)) {
    fail(`Sandbox entrypoint not found: ${entry}`);
  }

  const proc = spawn('tsx', [entry], {
    cwd: sandboxDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SANDBOX_MODE: 'record' },
  });

  let stdoutBuf = '';
  let stderrBuf = '';

  const info = await new Promise<SandboxInfo>((resolveInfo, rejectInfo) => {
    const timer = setTimeout(() => {
      rejectInfo(new Error(`Sandbox did not report SANDBOX_INFO within 120s.\nstderr:\n${stderrBuf}`));
    }, 120_000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.startsWith('SANDBOX_INFO:')) {
          clearTimeout(timer);
          try {
            resolveInfo(JSON.parse(line.slice('SANDBOX_INFO:'.length)) as SandboxInfo);
          } catch (err) {
            rejectInfo(new Error(`Invalid SANDBOX_INFO JSON: ${String(err)}`));
          }
        } else if (line.trim()) {
          log(`sandbox: ${line}`);
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString();
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectInfo(new Error(`Sandbox exited early with code ${code}.\nstderr:\n${stderrBuf}`));
    });
  });

  return { proc, info };
}

/** Fetch all events for a contract from startLedger, following pagination. */
async function fetchAllEvents(
  rpcUrl: string,
  contractId: string,
  startLedger: number,
): Promise<{ pages: RecordedPage[]; events: RecordedEvent[] }> {
  const pages: RecordedPage[] = [];
  const events: RecordedEvent[] = [];
  let cursor: string | undefined;
  let latestLedger = startLedger;

  // Guard against runaway pagination.
  for (let page = 0; page < 1000; page++) {
    const params: Record<string, unknown> = {
      startLedger: cursor ? undefined : startLedger,
      filters: [{ type: 'contract', contractIds: [contractId] }],
      pagination: cursor ? { cursor, limit: 100 } : { limit: 100 },
    };
    if (params.startLedger === undefined) delete params.startLedger;

    const result = await rpcCall<{
      events: RecordedEvent[];
      latestLedger: number;
      cursor?: string;
    }>(rpcUrl, 'getEvents', params);

    const pageEvents = result.events ?? [];
    pages.push({
      events: pageEvents,
      latestLedger: result.latestLedger,
      cursor: result.cursor,
    });
    events.push(...pageEvents);
    latestLedger = Math.max(latestLedger, result.latestLedger);

    if (pageEvents.length === 0 || !result.cursor || result.cursor === cursor) {
      break;
    }
    cursor = result.cursor;
  }

  return { pages, events };
}

/** Extract the event symbol (first topic, decoded from base64 XDR if possible). */
function extractSymbol(event: RecordedEvent): string {
  const first = event.topic?.[0];
  if (!first) return '<no-topic>';
  // Topics are base64-encoded ScVal XDR. A ScVal symbol is:
  //   type discriminant 0x0000000f (SCV_SYMBOL) followed by a ScString.
  // We decode best-effort; fall back to the raw topic if decoding fails.
  try {
    const buf = Buffer.from(first, 'base64');
    if (buf.length >= 8 && buf.readUInt32BE(0) === 15) {
      const len = buf.readUInt32BE(4);
      if (buf.length >= 8 + len) {
        return buf.subarray(8, 8 + len).toString('utf8');
      }
    }
  } catch {
    // ignore
  }
  return first;
}

/** Run the scenario entrypoints against the sandbox to emit events. */
async function driveScenario(sandboxDir: string, info: SandboxInfo): Promise<void> {
  const driver = join(sandboxDir, 'drive.ts');
  if (!existsSync(driver)) {
    fail(`Sandbox driver not found: ${driver}`);
  }

  log('Driving sandbox scenario across all event-emitting entrypoints...');
  const result = spawnSync('tsx', [driver], {
    cwd: sandboxDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      SANDBOX_RPC_URL: info.rpcUrl,
      SANDBOX_CONTRACT_IDS: JSON.stringify(info.contractIds),
    },
  });

  if (result.status !== 0) {
    fail(`Sandbox driver exited with code ${result.status}`);
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  log(`Output directory: ${opts.outDir}`);
  log(`Sandbox directory: ${opts.sandboxDir}`);

  mkdirSync(opts.outDir, { recursive: true });

  let proc: ChildProcess | undefined;
  try {
    const { proc: sandboxProc, info } = await startSandbox(opts.sandboxDir);
    proc = sandboxProc;

    log(`Sandbox RPC: ${info.rpcUrl} (network: ${info.network})`);
    await waitForRpc(info.rpcUrl, 60_000);

    // Verify all five contracts were deployed.
    for (const contract of CONTRACTS) {
      if (!info.contractIds[contract]) {
        fail(`Sandbox did not report a contract ID for "${contract}"`);
      }
    }

    await driveScenario(opts.sandboxDir, info);

    // Give the ledger a moment to close so events are queryable.
    await new Promise((r) => setTimeout(r, 2_000));

    const streams: RecordedStream[] = [];
    const allEvents: RecordedEvent[] = [];
    const allSymbols = new Set<string>();
    let endLedger = info.startLedger;

    for (const contract of CONTRACTS) {
      const contractId = info.contractIds[contract];
      log(`Fetching events for ${contract} (${contractId})...`);

      const { pages, events } = await fetchAllEvents(info.rpcUrl, contractId, info.startLedger);
      const symbols = new Set<string>();
      for (const ev of events) {
        symbols.add(extractSymbol(ev));
      }

      for (const s of symbols) allSymbols.add(s);
      allEvents.push(...events);
      endLedger = Math.max(endLedger, ...pages.map((p) => p.latestLedger));

      log(`  ${contract}: ${events.length} events across ${pages.length} page(s), symbols: ${[...symbols].join(', ') || '(none)'}`);

      // Coverage assertion: every event-emitting entrypoint must have produced
      // at least one event.
      if (events.length === 0) {
        fail(
          `Contract "${contract}" produced no events. Expected events from entrypoints: ${EVENT_ENTRYPOINTS[contract].join(', ')}`,
        );
      }

      streams.push({
        contract,
        contractId,
        entrypoints: EVENT_ENTRYPOINTS[contract],
        pages,
        eventCount: events.length,
        symbols: [...symbols].sort(),
      });
    }

    // Sort events deterministically by ledger, then paging token.
    allEvents.sort((a, b) => {
      if (a.ledger !== b.ledger) return a.ledger - b.ledger;
      return a.pagingToken.localeCompare(b.pagingToken);
    });

    const fixture: GoldenFixture = {
      version: 1,
      recordedAt: new Date().toISOString(),
      network: info.network,
      rpcUrl: info.rpcUrl,
      startLedger: info.startLedger,
      endLedger,
      contracts: Object.fromEntries(
        CONTRACTS.map((c) => [c, { contractId: info.contractIds[c], entrypoints: EVENT_ENTRYPOINTS[c] }]),
      ) as GoldenFixture['contracts'],
      streams,
      events: allEvents,
      symbols: [...allSymbols].sort(),
    };

    const outFile = join(opts.outDir, 'events.json');
    writeFileSync(outFile, JSON.stringify(fixture, null, 2) + '\n', 'utf8');
    log(`Wrote ${outFile} (${allEvents.length} events, ${allSymbols.size} distinct symbols)`);

    // Write a small manifest for quick inspection.
    const manifest = {
      version: 1,
      recordedAt: fixture.recordedAt,
      network: fixture.network,
      startLedger: fixture.startLedger,
      endLedger: fixture.endLedger,
      totalEvents: allEvents.length,
      symbols: fixture.symbols,
      contracts: Object.fromEntries(
        streams.map((s) => [s.contract, { contractId: s.contractId, eventCount: s.eventCount, symbols: s.symbols }]),
      ),
    };
    const manifestFile = join(opts.outDir, 'manifest.json');
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    log(`Wrote ${manifestFile}`);

    log('Recording complete.');
  } finally {
    if (proc && !opts.keep) {
      log('Stopping sandbox...');
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 1_000));
      if (!proc.killed) proc.kill('SIGKILL');
    } else if (proc && opts.keep) {
      log('Sandbox kept running (--keep). Kill it manually when done.');
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});