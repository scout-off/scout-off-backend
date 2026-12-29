# Soroban sandbox E2E (CI + local)

This job stands up a local Soroban network, deploys all five contracts,
initializes them, and runs a backend E2E suite against the live contracts
(#1117). It is intentionally separate from the fast unit CI — expect 15–30
minutes.

## What it covers

End-to-end against **really deployed** contracts (not mocks):

1. **Register → milestone → tier promotion**
2. **Subscribe → pay-to-contact**
3. **Admin pause / unpause**
4. Assertions that event topic shapes and contract error codes the backend
   consumes still match the deployed WASM (ABI / event / error drift).

## Contracts deployed

| Crate          | Env var                                                                     |
| -------------- | --------------------------------------------------------------------------- |
| `register`     | `REGISTER_CONTRACT_ID`                                                      |
| `progress`     | `PROGRESS_CONTRACT_ID`                                                      |
| `subscription` | `SUBSCRIPTION_CONTRACT_ID`                                                  |
| `connection`   | `CONNECTION_CONTRACT_ID`                                                    |
| `player_token` | `PLAYER_TOKEN_CONTRACT_ID` (deployed for completeness; not all paths wired) |

## Local reproduction

### Prerequisites

- Docker
- Rust toolchain with `wasm32-unknown-unknown`
- [Stellar CLI](https://developers.stellar.org/docs/tools/cli) (`stellar`)
- Node 20+

### 1. Start the sandbox network

```bash
docker compose -f scripts/soroban-sandbox/docker-compose.yml up -d
# Wait until RPC is ready (friendbot + RPC on localhost)
./scripts/soroban-sandbox/wait-for-rpc.sh
```

### 2. Build, deploy, initialize

```bash
./scripts/soroban-sandbox/deploy.sh
# Writes scripts/soroban-sandbox/.env.contracts with the five contract IDs
# and a funded PLATFORM_SECRET_KEY.
```

### 3. Run the backend E2E suite

```bash
set -a && source scripts/soroban-sandbox/.env.contracts && set +a
export SOROBAN_E2E=1
export JWT_SECRET=dev-jwt-secret-for-soroban-e2e
export NETWORK_PASSPHRASE="Standalone Network ; February 2017"
export SOROBAN_RPC_URL=http://localhost:8000/soroban/rpc
export HORIZON_URL=http://localhost:8000
npm test -- --runInBand --testPathPattern=tests/e2e/soroban
```

## CI

Workflow: `.github/workflows/soroban-e2e.yml`

- Triggers: `workflow_dispatch` and nightly cron
- Spins up `stellar/quickstart` (local network)
- Installs Stellar CLI + Rust, runs `deploy.sh`, then the E2E Jest project

## Upgrade harness (base → head)

The upgrade harness proves that upgrading a **live** instance from the
currently deployed contract version to the PR's version preserves storage,
roles and invariants. It runs in the same sandbox infrastructure as the E2E
suite and is wired into `.github/workflows/soroban-e2e.yml` for PRs that touch
`contracts/**`.

### How the WASMs are built

- **Base WASM**: built from the merge-base of the PR branch and `main` (or the
  last release tag when the merge-base is unavailable). The base contracts are
  deployed and initialized exactly as `deploy.sh` does.
- **Head WASM**: built from the PR's `contracts/**` sources. Only the compiled
  `.wasm` hash is used — the upgrade is performed through each contract's
  `upgrade()` entrypoint with the head WASM hash.

```bash
# Build both sides locally
./scripts/soroban-sandbox/upgrade-harness.sh build-base
./scripts/soroban-sandbox/upgrade-harness.sh build-head
```

### Seeding and asserting state

The harness deploys the base contracts, initializes roles, and writes
representative state for every storage type:

- players (register)
- milestones (progress)
- connections (connection)
- subscriptions (subscription)
- token holdings (player_token)

It then upgrades each of the five contracts via `upgrade()` with the head WASM
hash, runs any `migrate_*` entrypoints (`register::migrate_players`,
`player_token::migrate_player_step`, …) until they report completion, and reads
everything back.

Assertions:

- Every record is readable with identical semantics (field-by-field compare).
- Role memberships are unchanged.
- Pause state is unchanged.
- `version()` increases (once #1775 lands).

### Adding fixtures for a new storage type

When a contract introduces a new stored struct or key:

1. Add a seed step in `scripts/soroban-sandbox/upgrade-harness.sh` that writes a
   representative value of the new type through the contract's public API.
2. Add a read-back assertion that compares the pre-upgrade and post-upgrade
   values field by field.
3. If the type has a `migrate_*` entrypoint, add it to the migration loop so the
   harness runs it until completion.
4. Re-run the harness locally and commit the updated before/after state dump
   fixture.

### Artifacts

The job uploads a readable diff of the pre-upgrade and post-upgrade state dumps
as a workflow artifact (`upgrade-state-diff`). A breaking change to a stored
struct makes the job fail and the artifact shows exactly which field drifted.

## Golden-ledger replay (#2030)

Hand-written indexer fixtures often get XDR shapes, topic layouts and tuple
orders wrong. The golden-ledger harness records realistic event streams once
and replays them deterministically through the full indexer in CI.

### Recording

```bash
# Requires the sandbox network to be running (see above)
npx ts-node scripts/record-golden-ledgers.ts
```

The script exercises every contract entrypoint that emits an event and stores
the raw `getEvents` responses (XDR, ledgers, tx hashes) as JSON under
`tests/fixtures/golden/`.

### Replay

The replay test serves the recorded pages to `indexEvents()` through a fake RPC
(respecting pagination), then snapshots the derived tables (`events`,
`players`, `pending_milestones`, `validator_stats`, `subscriptions`, role
memberships) and the webhook/SSE payloads produced. Snapshots are reviewed
files — any decoder change shows up as a diff in the PR. The replay runs against
both SQLite and Postgres in `ci.yml`.

### Re-recording when contracts change intentionally

1. Start the sandbox and deploy the updated contracts (`deploy.sh`).
2. Re-run `scripts/record-golden-ledgers.ts` to refresh `tests/fixtures/golden/`.
3. Run the replay test with snapshot update enabled and review the diff.
4. Commit the refreshed fixtures and snapshots together with the contract
   change.

## Skipping

Tests under `tests/e2e/soroban/` no-op unless `SOROBAN_E2E=1`, so they never
block the fast unit CI.

## Acceptance vehicle

This suite is the acceptance test for the open "wire the backend to the real
Soroban call" issues — if a contract event topic or error variant drifts, the
assertions here fail before production.
