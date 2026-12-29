# PostgreSQL Migration Guide

This guide documents the process for migrating a Scout-Off backend deployment from SQLite to PostgreSQL.

## Overview

Scout-Off supports two database drivers:

- **SQLite** (default): Fast, simple, file-based. Suitable for single-instance deployments.
- **PostgreSQL** (opt-in): Network-accessible, supports horizontal scaling, concurrent connections.

The migration is reversible within a maintenance window.

> **Schema migrations vs. this guide:** this document covers moving an existing
> deployment's _data_ from SQLite to PostgreSQL. For how the `db/` directory's
> SQL _schema_ migrations are named, paired across dialects, and ordered, see
> [db/README.md](../db/README.md).

> **Helm chart default:** the `helm/scout-off-backend` chart ships with a
> single-replica, SQLite-backed default topology (`replicaCount: 1`, HPA and
> PDB disabled). Horizontal scaling (multiple replicas or the HPA) requires
> PostgreSQL — switch `env.DB_DRIVER` to `postgres` and provide
> `env.DATABASE_URL` **before** scaling. The chart loudly warns in its
> NOTES.txt output if you scale while still on SQLite. The chart mounts
> `/data` as an `emptyDir` by default; set `dataVolume.persistentVolumeClaim`
> to an existing claim to preserve SQLite data across pod replacement. Its
> default NetworkPolicy allows ingress only from pods in the release namespace;
> add external ingress-controller peers through `networkPolicy.additionalIngressFrom`.
> See DEPLOYMENT.md.

## Prerequisites

- PostgreSQL 12 or later
- `pg_dump` utility (included with PostgreSQL)
- Network connectivity between backend instances and PostgreSQL server
- Admin access to create databases and users

## Database Configuration

Before starting the backend, configure these environment variables:

| Variable                                    | Accepted Values                 | Default    | Purpose                                                                                         |
| ------------------------------------------- | ------------------------------- | ---------- | ----------------------------------------------------------------------------------------------- |
| `DB_DRIVER`                                 | `sqlite` or `postgres`          | `sqlite`   | Which database system to use; typos cause startup failure (no silent fallback)                  |
| `DATABASE_URL`                              | PostgreSQL connection string    | (none)     | **Required when `DB_DRIVER=postgres`**. Format: `postgresql://user:password@host:5432/dbname`   |
| `DATABASE_SSL`                              | `true`, `no-verify`, `false`    | (disabled) | TLS/SSL mode for PostgreSQL connections. See [SSL / TLS Configuration](#ssl--tls-configuration) |
| `DATABASE_POOL_SIZE`                        | Integer 1–100                   | `10`       | Maximum concurrent connections in the pool. Only used with `DB_DRIVER=postgres`                 |
| `DB_STATEMENT_TIMEOUT_MS`                   | Positive integer (milliseconds) | `25000`    | PostgreSQL server-side limit for each statement                                                 |
| `DB_QUERY_TIMEOUT_MS`                       | Positive integer (milliseconds) | `30000`    | Client-side query deadline; keep at or above the statement timeout                              |
| `DB_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS` | Positive integer (milliseconds) | `60000`    | PostgreSQL server-side limit for sessions idle inside a transaction                             |

The defaults bound normal statements before the application's 30-second request
timeout. PostgreSQL also closes idle transaction sessions after one minute so a
stalled transaction cannot hold a pooled connection indefinitely. For SQLite,
`SQLITE_BUSY_TIMEOUT_MS` (default `5000`) controls only lock contention; SQLite
queries themselves execute synchronously in the Node.js process.

### `DB_DRIVER` behavior

The backend **requires an explicit, valid `DB_DRIVER` value**:

- `DB_DRIVER=sqlite` — Use SQLite (local file-based, single-writer)
- `DB_DRIVER=postgres` — Use PostgreSQL (requires `DATABASE_URL`)
- Any other value (typo, misspelling) → **server fails at startup** with an error message

```
ERROR: DB_DRIVER="postgrez" is invalid. Must be one of: sqlite, postgres.
       Check for typos — an unrecognised value does NOT fall back to SQLite;
       the server will not start.
```

This is intentional: an undetected typo could silently cause a production deployment to use SQLite instead of the intended PostgreSQL, leading to lost data in a multi-replica scenario.

### `DATABASE_URL` format

When `DB_DRIVER=postgres`, provide a valid PostgreSQL URI:

```
postgresql://user:password@host:5432/dbname
```

Breaking this down:

- `user` — Database user (e.g., `scout_user`)
- `password` — User password (keep secure; use secrets management)
- `host` — PostgreSQL server hostname or IP
- `5432` — PostgreSQL port (default; adjust if your server runs on a different port)
- `dbname` — Database name (e.g., `scout_off`)

**Examples:**

Local development (Docker Compose):

```
DATABASE_URL=postgresql://scout_user:password@postgres:5432/scout_off
```

AWS RDS:

```
DATABASE_URL=postgresql://scout_user:password@scout-off-db.abc123.us-east-1.rds.amazonaws.com:5432/scout_off
```

Heroku Postgres:

```
# Heroku sets DATABASE_URL automatically; it looks like:
# postgresql://user:password@ec2-1-2-3-4.compute-1.amazonaws.com:5432/database
```

Supabase:

```
DATABASE_URL=postgresql://postgres:password@db.project-ref.supabase.co:5432/postgres
```

### `DATABASE_POOL_SIZE` guidance

| Deployment                        | Recommended | Notes                                                               |
| --------------------------------- | ----------- | ------------------------------------------------------------------- |
| Development (single instance)     | 5–10        | Conservative; local testing doesn't stress the pool                 |
| Staging (1–3 replicas)            | 10–20       | Moderate load; balance pool size against PgBouncer if used          |
| Production (3+ replicas with HPA) | 20–50       | Higher concurrency; monitor pool exhaustion via application metrics |

Each replica maintains its own pool, so a 3-replica deployment with `DATABASE_POOL_SIZE=20` opens up to 60 total connections to PostgreSQL. Ensure the PostgreSQL `max_connections` setting is at least `(replicas × pool_size) + 10` to account for admin and utility connections.

## Pre-Migration Checklist

- [ ] Back up current SQLite database file
- [ ] Plan maintenance window (expected downtime: 10-30 minutes depending on data size)
- [ ] Notify stakeholders of maintenance
- [ ] Test procedure in staging environment
- [ ] Verify PostgreSQL server capacity and connectivity

## Step 1: Set Up PostgreSQL

### Local Development (Docker Compose)

If using `docker-compose.yml`, the PostgreSQL service is already configured:

```bash
docker-compose up -d postgres
```

Verify connectivity:

```bash
docker-compose exec postgres psql -U scout_user -d scout_off -c "SELECT 1"
```

### Production Setup

Create a dedicated database and user:

```sql
-- Connect to PostgreSQL as admin
CREATE USER scout_user WITH PASSWORD '[strong-password]';
CREATE DATABASE scout_off OWNER scout_user;
GRANT ALL PRIVILEGES ON DATABASE scout_off TO scout_user;
```

## Step 2: Freeze writes and capture the source

Rehearse this procedure using a production backup in staging first. Upgrade
the SQLite deployment to this checkout so every migration is recorded before
the maintenance window. Migration 036 repairs historical dialect drift without
editing old migration files. Stop every API replica, indexer, webhook retry
worker, retention job and other writer. An HTTP maintenance page alone does
not stop background writers. Keep PostgreSQL application instances stopped.

Create a consistent backup using SQLite's backup API/CLI (including committed
WAL contents); do not copy only the `.db` file while its WAL may be live:

```bash
sqlite3 /data/scout-off.db ".backup '/backups/scout-off-cutover.db'"
```

Keep this backup immutable throughout copy and resume. Preserve the existing
encryption keys and any external export/audit archives: database rows contain
archive paths, and migrating those rows does not move the corresponding files.

## Step 3: Copy into an empty PostgreSQL target

Use a dedicated empty database/schema owned by the migration user, with the
same connection/TLS settings intended for the application. Run from a checkout
with development dependencies installed (the CLI uses ts-node):

```bash
export DATABASE_URL='postgresql://scout_user:[password]@postgres-host:5432/scout_off'
export DATABASE_SSL=true
npm run db:migrate-to-postgres -- --sqlite /backups/scout-off-cutover.db --batch-size 500
```

The tool opens SQLite read-only in one snapshot and applies PostgreSQL
migrations. It compares the complete migration history, validates any stored
file checksums, rejects table/column drift, orders tables by foreign keys,
and streams rows using SQLite iterators and bounded multi-row inserts.
Migration-seeded feature flags are replaced with their exact source contents.
Integer booleans become native booleans only where the target schema requires
them; JSON/JSONB columns are parsed where present. JSON stored as TEXT stays
TEXT. Epoch units, null timestamps, encrypted notes and webhook secrets remain
unchanged. No decryption is performed.

Each batch and its `_migration_progress` checkpoint commit atomically. If the
process or network fails, keep writes frozen and use the identical backup:

```bash
npm run db:migrate-to-postgres -- --sqlite /backups/scout-off-cutover.db --batch-size 500 --resume
```

Resume validates source contents, row order and the migration bundle against
the manifest before continuing. It never ignores duplicate keys. A fresh run
refuses any occupied target schema; resume requires a manifest created by the
tool. If schema preparation failed before the manifest committed, provision a
new empty target and rerun. If the source changes, create a new frozen backup
and a new empty target. This tool is an offline copy, not incremental replication.

## Step 4: Verify, perform the final copy and cut over

The CLI prints every application table's source count, target count, 256-bit
order-independent checksum and verification status. Checksums hash canonical
rows and add hashes modulo 2^256, preserving duplicate multiplicity. All tables
must report `verified: true` and the process must exit successfully. It resets
every serial sequence after copying (including empty tables) and blocks target
writes while verifying. Retain the report in the change record.

If rehearsal used an earlier snapshot, repeat the full copy from the final
frozen backup into a new empty target. Do not resume an old rehearsal against a
newer source. While external writes remain blocked, point one backend at the
verified target using `DB_DRIVER=postgres`, the same `DATABASE_URL`, TLS settings
and encryption keys. Check readiness, player/scout reads, role introspection,
audit verification and an approved test write. Then enable workers and restore
traffic. Keep the SQLite backup and verification report through the rollback
window. The progress table may remain for diagnosis; do not use `--resume`
after production writes have begun.

## Step 5: Configure for Production

Update your deployment configuration:

### Docker Compose

```yaml
services:
  backend:
    environment:
      DB_DRIVER: postgres
      DATABASE_URL: 'postgresql://scout_user:${DB_PASSWORD}@postgres:5432/scout_off'
```

### Kubernetes / Other Orchestration

Set environment variables in your deployment manifest:

```yaml
env:
  - name: DB_DRIVER
    value: 'postgres'
  - name: DATABASE_URL
    valueFrom:
      secretKeyRef:
        name: db-credentials
        key: connection-url
```

## Step 6: Enable Horizontal Scaling

With PostgreSQL, multiple backend replicas can safely share the same database.
This section describes exactly what "safely" means here (#1014) — concretely,
not as a general promise.

> **Helm chart:** scaling is a two-step change — first set `env.DB_DRIVER: postgres`
> and provide `env.DATABASE_URL` (plus `DATABASE_SSL` for managed providers), then
> raise `replicaCount` and/or enable `hpa.enabled`. Doing it in the opposite order
> (scaling while still on SQLite) is exactly the broken combination the chart's
> default topology guards against:

```yaml
# Example: 3 backend replicas
replicas: 3
```

### What every instance actually does

- **Connects to the same PostgreSQL database** through its own connection
  pool (`pg.Pool`, default size 10, configurable via `DATABASE_POOL_SIZE`
  (1-100) — see `PostgresDriver`'s constructor in
  `src/db/postgres-driver.ts`). Every query is genuinely `await`-ed against
  that pool; there is no busy-waiting or blocking of the Node event loop, so
  concurrent requests within and across replicas are served in parallel
  (bounded by pool size), not serialized.
- **Every application code path goes through the same `DbDriver` abstraction**
  on both SQLite and PostgreSQL (`src/db/driver.ts`) — the raw
  `better-sqlite3` handle (`getDb()`) is no longer reachable from application
  code outside the driver implementations themselves, so behavior (return
  shapes, error semantics, transactional guarantees) is the same regardless
  of which driver a given deployment runs.
- **Multi-statement writes run inside a real transaction**
  (`driver.transaction(fn)`), which on PostgreSQL is a genuine
  `BEGIN`/`COMMIT`/`ROLLBACK` on one dedicated pooled connection per call —
  not row-level locking in the general sense, and not automatic protection
  against every possible race. A transaction only prevents another
  transaction from observing its uncommitted writes; it does **not** by
  itself stop two concurrent transactions from both reading the same "last
  row" under PostgreSQL's default READ COMMITTED isolation and then both
  writing based on that stale read.
- **The one place in this codebase where that specific race matters — the
  audit-log hash chain's "read the previous hash, then insert" sequence
  (`insertAuditLog` in `src/db/index.ts`) — is closed explicitly**, via
  `tx.lockForWrite('audit_log')` (`DbTxHandle.lockForWrite`,
  `src/db/driver.ts`). On PostgreSQL this takes a transaction-scoped
  advisory lock (`pg_advisory_xact_lock`) before the read, so concurrent
  `insertAuditLog` calls across every replica linearize instead of racing;
  on SQLite it's a no-op because `SqliteDriver` already serializes all
  transactions on its single connection. This is what makes the hash chain
  provably unbroken under concurrent load — verified by a live-Postgres test
  that fires 120 simultaneous inserts and checks the resulting chain has no
  gaps (`tests/db/postgresIntegration.test.ts`).
- **`audit_log.hash` and `audit_log.event_source` are `NOT NULL` on both
  drivers** (`db/012_audit_log_hash_chain_postgres.sql`,
  `db/014_audit_log_hash_not_null_postgres.sql`) — a previous version of the
  PostgreSQL schema allowed `NULL` in both columns, silently weakening the
  tamper-evidence guarantee the hash chain exists to provide. A write that
  fails now throws (`insertAuditLog` propagates the error;
  `logAuditEvent` logs it at `critical` severity and rethrows) rather than
  being silently dropped.
- **SQLite's single-writer connection uses WAL mode and a 5-second
  `busy_timeout`** (`src/db/index.ts`) so readers and a writer can proceed
  concurrently instead of blocking on the default rollback journal, and a
  write under transient lock contention waits and retries at the SQLite
  engine level instead of failing immediately with `SQLITE_BUSY`.
- **No general row-level locking is applied outside the audit-log path
  described above.** Other multi-statement writes in this codebase (player
  upserts, feature-flag toggles, saved-search CRUD, etc.) are each scoped to
  a single logical resource keyed by its own primary key, so ordinary
  PostgreSQL MVCC/row-versioning semantics under READ COMMITTED are
  sufficient — there is no other "read stale value across two connections,
  then write" sequence in the current codebase. If you add one, it needs the
  same `lockForWrite`-style treatment; a transaction alone does not
  guarantee it's race-free.
- **Connection pooling via PgBouncer or pgpool2 remains optional** — see
  [PostgreSQL Connection Pooling](#postgresql-connection-pooling-optional)
  below. `pg.Pool`'s own per-process pooling is sufficient for most
  deployment sizes; an external pooler helps once you're running many
  replicas against a database with a limited `max_connections`.

## Local read-replica testing

The default `docker-compose.yml` profile is unchanged: `docker compose up` still
starts the single `postgres` service and the SQLite-backed backend. To exercise
read-replica support (`src/db/read-replica.ts`, `DATABASE_READ_URLS`,
`DATABASE_REPLICA_MAX_LAG_SECONDS`) locally, opt in to the `replica` profile:

```bash
docker compose --profile replica up -d
```

This starts three additional services:

| Service            | Purpose                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------- |
| `postgres-primary` | Primary PostgreSQL node configured with `wal_level=replica`, a replication user and a `pg_hba.conf` entry |
| `postgres-replica` | Standby initialised with `pg_basebackup` and `primary_conninfo`, streaming WAL from the primary          |
| `backend-replica`  | Backend wired to both nodes for replica testing                                                           |

`backend-replica` sets:

```yaml
environment:
  DB_DRIVER: postgres
  DATABASE_URL: postgresql://scout_user:password@postgres-primary:5432/scout_off
  DATABASE_READ_URLS: postgresql://scout_user:password@postgres-replica:5432/scout_off
  DATABASE_REPLICA_MAX_LAG_SECONDS: '5'
```

Both PostgreSQL services define health checks (`pg_isready`), and
`backend-replica` uses `depends_on` with `condition: service_healthy` for both
`postgres-primary` and `postgres-replica`, so the backend only starts once the
primary is accepting connections and the standby has finished its base backup
and is ready to serve reads.

### Verify replication

```bash
# On the primary: the standby should appear as streaming
docker compose exec postgres-primary \
  psql -U scout_user -d scout_off -c "SELECT client_addr, state, sent_lsn, replay_lsn FROM pg_stat_replication;"

# On the replica: confirm it is in recovery and how far behind it is
docker compose exec postgres-replica \
  psql -U scout_user -d scout_off -c "SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();"
```

### Simulate lag

`scripts/replica-lag.sh` pauses and resumes WAL replay on the standby so you can
observe lag detection and failover to the primary:

```bash
# Pause WAL replay (replica falls behind the primary)
./scripts/replica-lag.sh pause

# Resume WAL replay (replica catches up)
./scripts/replica-lag.sh resume
```

While replay is paused, writes committed on the primary are not visible on the
replica. Once the replica's lag exceeds `DATABASE_REPLICA_MAX_LAG_SECONDS`, the
backend marks the replica unhealthy and routes reads to the primary instead.

### Confirm failover to the primary

Query the backend health endpoint and inspect the replica status:

```bash
curl -s http://localhost:3001/health | jq .
```

With replay paused and lag above the threshold, the replica should be reported
as unhealthy (or excluded from the read pool) and reads should be served by
`postgres-primary`. Resume replay with `./scripts/replica-lag.sh resume` and the
replica becomes healthy again after it catches up.

Tear the profile down with:

```bash
docker compose --profile replica down -v
```

## Rollback Procedure
=======

If issues arise, rollback to SQLite:

1. Stop all backend instances
2. Verify SQLite database file still exists and is backed up
3. Set environment variables back to SQLite:

```bash
export DB_DRIVER=sqlite
export DB_PATH=scout-off.db
```

4. Restart backend instances

Before PostgreSQL accepts production writes, rollback can restore the frozen
SQLite snapshot and original environment immediately. After any PostgreSQL
writes, stop traffic and workers again and preserve a PostgreSQL backup. Those
writes are absent from SQLite: reconcile/replay them through an approved data
recovery procedure before reopening SQLite, or repair PostgreSQL forward.
Blindly switching back after writes would lose data. This CLI does not implement
reverse replication. Preserve audit archives, checkpoint files and encryption
keys alongside the restored database.

## SSL / TLS Configuration

Most managed PostgreSQL providers — including **AWS RDS**, **Heroku Postgres**, **Supabase**,
**Neon**, and **Railway** — require or strongly recommend SSL for external connections. The
backend exposes the `DATABASE_SSL` environment variable to control TLS behaviour.

### DATABASE_SSL values

| Value                  | Effect                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| `true` (or `1`, `yes`) | Enable SSL with full certificate verification (**recommended for production**)              |
| `no-verify`            | Enable SSL transport but skip certificate verification (dev/staging with self-signed certs) |
| `false` / unset        | Disable SSL entirely (local or private-network Postgres without TLS)                        |

### Provider-specific examples

#### AWS RDS / Aurora

RDS requires SSL and provides a CA bundle. For simple setups, `DATABASE_SSL=true` is enough
because the RDS CA is in the system trust store used by the `pg` library.

```bash
DATABASE_SSL=true
DATABASE_URL="postgresql://scout_user:password@your-rds-host.region.rds.amazonaws.com:5432/scout_off"
```

If you need to specify the CA bundle explicitly, do so via `PGSSLROOTCERT` (a standard `libpq`
environment variable respected by the underlying `pg` library):

```bash
DATABASE_SSL=true
PGSSLROOTCERT=/path/to/rds-combined-ca-bundle.pem
```

#### Heroku Postgres

Heroku Postgres runs on AWS and uses a self-signed CA that is not in the system trust store.
Use `no-verify` in review apps and `true` with `PGSSLROOTCERT` in production:

```bash
# Review apps / staging — acceptable shortcut
DATABASE_SSL=no-verify
DATABASE_URL="$DATABASE_URL"   # Heroku auto-sets this

# Production — download the CA cert from the Heroku dashboard
DATABASE_SSL=true
PGSSLROOTCERT=/path/to/heroku-server-ca.pem
```

> **Note**: Heroku recommends disabling `rejectUnauthorized` only in ephemeral environments.
> Use a pinned CA cert in production.

#### Supabase

Supabase uses a valid certificate signed by a trusted CA. `DATABASE_SSL=true` works out of the
box:

```bash
DATABASE_SSL=true
DATABASE_URL="postgresql://postgres:password@db.your-project-ref.supabase.co:5432/postgres"
```

#### Neon / Railway

Both Neon and Railway provision certificates through Let's Encrypt (trusted by default):

```bash
DATABASE_SSL=true
DATABASE_URL="postgresql://user:password@your-host/dbname?sslmode=require"
```

#### Local development (no TLS)

When running Postgres locally or inside a private Docker network with no TLS configured:

```bash
DATABASE_SSL=false   # or leave unset
DATABASE_URL="postgresql://scout_user:password@localhost:5432/scout_off"
```

### How it works internally

`DATABASE_SSL` is parsed in `src/config.ts` and passed to `PostgresDriver` in
`src/db/postgres-driver.ts`:

- `DATABASE_SSL=true` → `{ rejectUnauthorized: true }` (full verification)
- `DATABASE_SSL=no-verify` → `{ rejectUnauthorized: false }` (transport only)
- `DATABASE_SSL=false` / unset → no `ssl` option passed (plaintext)

## PostgreSQL Connection Pooling (Optional)

For high-concurrency deployments, use PgBouncer or pgpool2:

### PgBouncer Example

```ini
[databases]
scout_off = host=postgres port=5432 dbname=scout_off user=scout_user password=password

[pgbouncer]
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 25
```

Then connect backend to PgBouncer:

```bash
DATABASE_URL="postgresql://scout_user:password@pgbouncer:6432/scout_off"
```

## Performance Tuning

### PostgreSQL Configuration (`postgresql.conf`)

For typical Scout-Off workloads:

```ini
# Connection limits
max_connections = 200
superuser_reserved_connections = 3

# Memory
shared_buffers = 256MB
effective_cache_size = 1GB
work_mem = 4MB
maintenance_work_mem = 64MB

# WAL
wal_buffers = 16MB
checkpoint_completion_target = 0.9

# Query planning
random_page_cost = 1.1  # For SSD storage
```

### Create Indexes for Common Queries

Indexes are created by migrations, but monitor slow query log:

```bash
# Enable slow query logging
ALTER SYSTEM SET log_min_duration_statement = 100;  -- Log queries >100ms
SELECT pg_reload_conf();
```

## Troubleshooting

### Connection Refused

Verify PostgreSQL is running and accessible:

```bash
psql -h postgres-host -U scout_user -d scout_off -c "SELECT 1"
```

### Migration Fails

Check the backend logs for specific error messages. Common issues:

- **Permission denied**: User lacks permissions on the database
- **Disk full**: PostgreSQL server out of disk space
- **Timezone issues**: Ensure PostgreSQL and backend use compatible timezone settings

### Performance Issues Post-Migration

- Run `ANALYZE` to update table statistics:

```sql
ANALYZE;
```

- Check for missing indexes:

```sql
SELECT * FROM pg_stat_user_indexes WHERE idx_scan = 0;
```

## FAQ

**Q: Can I keep SQLite for backups?**

A: Yes. Continue to back up PostgreSQL using `pg_dump`:

```bash
pg_dump -h postgres-host -U scout_user scout_off | gzip > backup-$(date +%Y%m%d).sql.gz
```

**Q: What about read replicas?**

A: The backend supports streaming read replicas via `DATABASE_READ_URLS` and
`DATABASE_REPLICA_MAX_LAG_SECONDS`. For local testing, use the opt-in `replica`
compose profile described in
[Local read-replica testing](#local-read-replica-testing). For production,
refer to the PostgreSQL documentation for setting up standby replicas.

**Q: How do I monitor PostgreSQL?**

A: Use tools like:

- `pg_stat_statements` (query performance)
- `pgAdmin` (web UI)
- `Prometheus + postgres_exporter` (metrics)

**Q: How is the PostgreSQL driver actually tested — is it just mocked?**

A: No. `.github/workflows/ci.yml`'s `postgres` job runs the application test
suite against a real `postgres:16-alpine` service container on every push
and pull request. You can run the same thing locally with
`npm run test:postgres` against a Postgres instance reachable at
`DATABASE_URL` (`docker-compose up -d postgres` starts one). Separately,
`tests/db/postgresIntegration.test.ts` runs against a live instance too
(set `POSTGRES_TEST_URL` or `DATABASE_URL`) and specifically proves: 60+
concurrent queries complete in pool-bounded parallel time (not serialized),
a slow in-flight query never blocks the Node event loop, `NULL` inserts
into `audit_log.hash`/`event_source` are rejected, and 120 simultaneous
audit-log writes produce zero silent loss with an unbroken hash chain.

A small set of suites is still excluded from the Postgres CI job /
`test:postgres` because they exercise SQLite-specific or sync-`getDb()`
paths. `tests/routes/adminPagination.test.ts` was re-enabled (fully
mocked — passes under `DB_DRIVER=postgres`). Remaining exclusions and the
follow-ups needed for each (file a tracking issue per exclusion if one
does not already exist; related work under #1014 / #1018):

| Suite                                                                                                                                             | Why excluded / follow-up                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `tests/services/indexer.test.ts`, `indexerDispatch.test.ts`, `tierPromotion.test.ts`, `tests/routes/reindex.test.ts`, `tests/db/backfill.test.ts` | Raw `getDb()` / SQLite SQL in indexer/reindex/tier/backfill paths |
| `tests/services/webhooks.test.ts`, `tests/controllers/webhookAdminController.test.ts`                                                             | Sync `getDb()` in webhook delivery / admin                        |
| `tests/routes/adminExport.test.ts`, `exportStreaming.test.ts`, `adminQuerySchema.test.ts`                                                         | `better-sqlite3` `.iterate()` / export streaming assumptions      |
| `tests/e2e/milestonePromotion.e2e.test.ts`, `scoutUnlock.e2e.test.ts`                                                                             | E2E suites still SQLite-oriented                                  |
| `tests/db/sqlInjectionRegression.test.ts`                                                                                                         | Driver-specific SQL regression harness                            |
| `tests/routes/playerListFreshness.test.ts`, `trialOffers.test.ts`                                                                                 | Suites that call sync `getDb()` directly                          |
| `tests/routes/adminAuditTrail.test.ts`                                                                                                            | Audit-trail path still tied to SQLite assumptions                 |

Keep CI and `package.json` `test:postgres` ignore lists in sync when
re-enabling a suite.

## Support

For issues with the migration or PostgreSQL driver support, open an issue on the project repository with:

- Error messages from backend logs
- PostgreSQL version
- Data size (approx. table row counts)
- Deployment environment (Docker, Kubernetes, etc.)
