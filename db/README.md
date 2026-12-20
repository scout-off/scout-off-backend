# Database Migrations

This directory contains the project's SQL migrations, applied in order by the
migration runner in [`src/db/migrate.ts`](../src/db/migrate.ts). See
[CONTRIBUTING.md](../CONTRIBUTING.md#database-migrations) for how to check
status and apply pending migrations, and
[docs/postgres-migration.md](../docs/postgres-migration.md) for running
migrations against PostgreSQL.

## Running Migrations

### Check Status

To see which migrations have been applied and which are pending:

```bash
npm run db:migrate:status
```

This command exits with code 0 if the database is up-to-date, or code 2 if
migrations are pending. Use this in CI/CD to gate deployments or in readiness checks.

### Apply Migrations

To apply all pending migrations:

```bash
npm run db:migrate
```

This is safe to run multiple times (migrations are idempotent). It can also be
run as a one-off container command or Kubernetes Job (see **Deployment** below).

### Get Current Version

To see which migration was last applied:

```bash
npm run db:migrate:version
```

This prints the filename ID of the last applied migration, plus metadata about
the expected vs. current schema version.

## Naming convention

Each migration is a pair of files:

```
NNN_description.sql            # SQLite (default dialect)
NNN_description_postgres.sql   # PostgreSQL counterpart
```

`NNN` is a zero-padded, three-digit prefix. Every SQLite migration must have a
matching `_postgres.sql` file with the same `NNN_description` base name — the
runner uses this pairing (`getDialectCounterpart`) to run the hand-written
file for the driver actually in use instead of relying on its best-effort
`convertSqlToPostgres` / `convertPostgresToSqlite` syntax converter, which
only handles simple substitutions and cannot translate real dialect-specific
logic (e.g. SQLite's `json_extract()` vs Postgres's `->>` operator).

## Ordering

The runner reads all files in the directory and sorts them with a plain
alphabetical `Array.sort()` — there is no separate sequencing metadata.
Two things follow from that:

- **Repeated prefixes** (e.g. multiple `002_*.sql` files) run in alphabetical
  order of the part after the prefix, not creation order. For example
  `002_audit_log.sql`, `002_player_profile_history.sql`,
  `002_trial_offer_events.sql`, and `002_validators.sql` all share prefix
  `002` and run in that alphabetical sequence. Only give two migrations the
  same prefix when their relative order genuinely doesn't matter (no shared
  table/column dependency between them).
- **A SQLite file always sorts before its own `_postgres` counterpart**,
  because `.` (`.sql`) sorts before `_` (`_postgres.sql`) — e.g.
  `002_audit_log.sql` before `002_audit_log_postgres.sql`. This is incidental
  to the pairing mechanism above, not something migration authors need to
  manage by hand.

## Adding a new migration

1. Pick the next unused `NNN` prefix (check the highest existing prefix
   across both dialects).
2. Add `NNN_description.sql` (SQLite) and `NNN_description_postgres.sql`
   (PostgreSQL) with equivalent schema changes.
3. If the migration needs to be reversible, add matching `.down.sql` files
   (see existing `*.down.sql` files for examples) — these are excluded from
   the forward-migration file list and only read when rolling back.
4. Run `npm run migration:status` to confirm the forward-migration files are
   listed (rollback `.down.sql` files are excluded), then apply them locally
   to verify they succeed against both drivers before opening a PR.

## Migration safety and expand/contract workflow

Deployments are rolling: the previous application version keeps serving
traffic while the pre-upgrade migration Job runs, and old pods may still be
running after the new schema is in place. Every migration must therefore be
safe to apply while the old code is live, and must not hold long locks on
large tables.

`scripts/lint-migrations.js` enforces this. Run it locally with:

```bash
npm run lint:migrations
```

In pull requests CI lints only the migrations added or changed relative to the
base branch; a nightly job lints the whole `db/` directory.

### Rules

The linter parses each `db/*_postgres.sql` migration (and the SQLite twins
where the construct is meaningful) with a real SQL parser and flags:

1. **Destructive DDL** — `DROP TABLE`, `DROP COLUMN`, `RENAME TABLE`,
   `RENAME COLUMN`. Old pods still reference the old name or column.
2. **Type changes** — `ALTER COLUMN ... TYPE` (or `SET DATA TYPE`), which
   rewrites the table and can fail against rows written by the old code.
3. **`NOT NULL` without a default** — `ADD COLUMN ... NOT NULL` with no
   `DEFAULT`, or `ALTER COLUMN ... SET NOT NULL` without a preceding backfill
   migration that populates the column.
4. **Non-concurrent index creation** — `CREATE INDEX` without `CONCURRENTLY`
   on a table listed as large in the linter configuration
   (`scripts/lint-migrations.config.json`, `largeTables`). A plain
   `CREATE INDEX` takes a `SHARE` lock that blocks writes for the duration of
   the build.
5. **Missing idempotency guards** — `CREATE TABLE`, `CREATE INDEX`,
   `DROP TABLE`, `DROP INDEX`, `ADD COLUMN`, `DROP COLUMN` without the
   matching `IF NOT EXISTS` / `IF EXISTS` clause. Migrations are re-run by the
   runner and must be safe to apply twice.

### Opting out

Some changes are genuinely required (for example, contracting a column that
has been unused for several releases). Opt out with a comment on the line
immediately above the statement:

```sql
-- migration-lint: allow drop_column reason="column removed after 3 releases; no readers remain"
ALTER TABLE players DROP COLUMN legacy_score;
```

The rule name is the kebab-case identifier printed by the linter (for example
`drop-column`, `rename-table`, `type-change`, `not-null-without-default`,
`non-concurrent-index`, `missing-if-exists`). A `reason="..."` is mandatory —
the linter rejects opt-outs without one so reviewers can see the justification
in the diff. Opt-outs are reviewed like any other code.

### Two-phase expand/contract

Never combine a schema change with the code that depends on it in one release.
Instead:

1. **Expand** (release N): add the new column or table in a backwards-compatible
   way — nullable, or `NOT NULL DEFAULT ...` so old pods keep working. Add any
   new indexes with `CREATE INDEX CONCURRENTLY`. Deploy the migration first,
   then the application code that writes to both the old and new shape.
2. **Backfill** (release N or N+1): a separate migration populates the new
   column for existing rows in batches. Do not add `NOT NULL` in the same
   migration as the backfill; add it in a later migration once the backfill
   has completed and been verified.
3. **Switch reads** (release N+1): application code reads from the new column
   and stops writing the old one. This is a code-only change.
4. **Contract** (release N+2 or later): once no running version references the
   old column or table, drop or rename it in a migration with an explicit
   opt-out comment and reason.

### `CREATE INDEX CONCURRENTLY` and transactions

`CREATE INDEX CONCURRENTLY` cannot run inside a transaction block. The
migration runner in [`src/db/migrate.ts`](../src/db/migrate.ts) wraps each
migration file in a transaction by default, so a migration that contains
`CONCURRENTLY` must be marked to run outside one. Put the marker comment at
the top of the file:

```sql
-- migration-lint: no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_players_email ON players (email);
```

The runner detects this marker and executes the file statement-by-statement
without a surrounding `BEGIN`/`COMMIT`. Because there is no transaction, a
failed `CONCURRENTLY` build can leave an `INVALID` index behind; the migration
must therefore be idempotent (`IF NOT EXISTS`) and, if needed, drop the
invalid index before retrying.

### Existing migrations

All migrations already in `db/` pass the linter. Where historical migrations
predate these rules (for example early `DROP COLUMN` statements or
non-concurrent index builds on tables that were small at the time), they carry
explicit `-- migration-lint: allow ... reason="..."` opt-outs documenting why
the change was safe when it shipped. Do not remove those opt-outs.
