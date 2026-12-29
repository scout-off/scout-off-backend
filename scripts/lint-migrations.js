#!/usr/bin/env node
'use strict';

/**
 * Migration safety linter for Postgres (and SQLite twin) migrations.
 *
 * Encodes the expand/contract rules so that a migration is safe to run while
 * the previous application version is still serving traffic.
 *
 * Usage:
 *   node scripts/lint-migrations.js [options] [files...]
 *
 * Options:
 *   --all                 Lint every migration in db/ (nightly mode).
 *   --changed             Lint only migrations changed relative to the base
 *                         branch (PR mode). Default when no files are given
 *                         and --all is not set.
 *   --base <ref>          Base ref for --changed (default: origin/main, falling
 *                         back to main, then HEAD~1).
 *   --large-tables <list> Comma-separated list of "large" tables that require
 *                         CREATE INDEX CONCURRENTLY. Overrides config.
 *   --config <path>       Path to a JSON config file (default:
 *                         scripts/migration-lint.config.json if present).
 *   --quiet               Only print violations and the summary.
 *   --help                Show this help.
 *
 * Exit code is non-zero when any violation is found.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DB_DIR = path.join(REPO_ROOT, 'db');
const DEFAULT_CONFIG_PATH = path.join(__dirname, 'migration-lint.config.json');

const RULES = {
  DROP_TABLE: 'drop_table',
  DROP_COLUMN: 'drop_column',
  RENAME_TABLE: 'rename_table',
  RENAME_COLUMN: 'rename_column',
  TYPE_CHANGE: 'type_change',
  NOT_NULL_WITHOUT_DEFAULT: 'not_null_without_default',
  NOT_NULL_WITHOUT_BACKFILL: 'not_null_without_backfill',
  CREATE_INDEX_NOT_CONCURRENT: 'create_index_not_concurrent',
  MISSING_IF_EXISTS: 'missing_if_exists',
  MISSING_IF_NOT_EXISTS: 'missing_if_not_exists',
};

const RULE_DESCRIPTIONS = {
  [RULES.DROP_TABLE]: 'Dropping a table breaks the previous application version.',
  [RULES.DROP_COLUMN]: 'Dropping a column breaks the previous application version.',
  [RULES.RENAME_TABLE]: 'Renaming a table breaks the previous application version.',
  [RULES.RENAME_COLUMN]: 'Renaming a column breaks the previous application version.',
  [RULES.TYPE_CHANGE]: 'Changing a column type can rewrite the table and hold a long lock.',
  [RULES.NOT_NULL_WITHOUT_DEFAULT]:
    'Adding a NOT NULL column without a DEFAULT fails on non-empty tables.',
  [RULES.NOT_NULL_WITHOUT_BACKFILL]:
    'Adding a NOT NULL column requires a preceding backfill migration.',
  [RULES.CREATE_INDEX_NOT_CONCURRENT]:
    'CREATE INDEX without CONCURRENTLY holds a lock that blocks writes on large tables.',
  [RULES.MISSING_IF_EXISTS]: 'Destructive DDL should use IF EXISTS for idempotency.',
  [RULES.MISSING_IF_NOT_EXISTS]: 'DDL should use IF NOT EXISTS for idempotency.',
};

const DEFAULT_LARGE_TABLES = [
  'users',
  'accounts',
  'sessions',
  'events',
  'audit_logs',
  'messages',
  'notifications',
  'orders',
  'payments',
  'subscriptions',
];

// ---------------------------------------------------------------------------
// SQL parser loading
// ---------------------------------------------------------------------------

let pgParser = null;
let parserLoadError = null;

function loadParser() {
  if (pgParser || parserLoadError) return pgParser;
  const candidates = ['pgsql-ast-parser', 'libpg-query'];
  for (const name of candidates) {
    try {
      // eslint-disable-next-line global-require, import/no-dynamic-require
      pgParser = require(name);
      return pgParser;
    } catch (err) {
      parserLoadError = err;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    all: false,
    changed: false,
    base: null,
    largeTables: null,
    config: null,
    quiet: false,
    help: false,
    files: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all') opts.all = true;
    else if (arg === '--changed') opts.changed = true;
    else if (arg === '--quiet') opts.quiet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--base') {
      opts.base = argv[++i];
    } else if (arg.startsWith('--base=')) {
      opts.base = arg.slice('--base='.length);
    } else if (arg === '--large-tables') {
      opts.largeTables = argv[++i];
    } else if (arg.startsWith('--large-tables=')) {
      opts.largeTables = arg.slice('--large-tables='.length);
    } else if (arg === '--config') {
      opts.config = argv[++i];
    } else if (arg.startsWith('--config=')) {
      opts.config = arg.slice('--config='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.files.push(arg);
    }
  }
  return opts;
}

function printHelp() {
  const lines = [
    'Usage: node scripts/lint-migrations.js [options] [files...]',
    '',
    'Options:',
    '  --all                 Lint every migration in db/ (nightly mode).',
    '  --changed             Lint only migrations changed relative to the base branch.',
    '  --base <ref>          Base ref for --changed (default: origin/main).',
    '  --large-tables <list> Comma-separated list of large tables.',
    '  --config <path>       Path to a JSON config file.',
    '  --quiet               Only print violations and the summary.',
    '  --help                Show this help.',
    '',
    'Rules:',
    ...Object.values(RULES).map((r) => `  ${r}: ${RULE_DESCRIPTIONS[r]}`),
    '',
    'Opt-out: add a comment to the migration:',
    '  -- migration-lint: allow <rule> reason="why this is safe"',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadConfig(opts) {
  let config = {};
  const configPath = opts.config
    ? path.resolve(process.cwd(), opts.config)
    : DEFAULT_CONFIG_PATH;
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      throw new Error(`Failed to parse config ${configPath}: ${err.message}`);
    }
  }
  let largeTables = config.largeTables || DEFAULT_LARGE_TABLES;
  if (opts.largeTables) {
    largeTables = opts.largeTables
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return {
    largeTables: new Set(largeTables.map((t) => t.toLowerCase())),
    ignore: new Set((config.ignore || []).map((p) => p.toLowerCase())),
  };
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------

function listAllMigrations() {
  if (!fs.existsSync(DB_DIR)) return [];
  return fs
    .readdirSync(DB_DIR)
    .filter((f) => /_postgres\.sql$/.test(f) || /_sqlite\.sql$/.test(f))
    .map((f) => path.join(DB_DIR, f))
    .sort();
}

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (err) {
    return null;
  }
}

function resolveBaseRef(explicit) {
  if (explicit) return explicit;
  const candidates = ['origin/main', 'origin/master', 'main', 'master', 'HEAD~1'];
  for (const ref of candidates) {
    const out = git(['rev-parse', '--verify', '--quiet', ref]);
    if (out) return ref;
  }
  return null;
}

function listChangedMigrations(baseRef) {
  if (!baseRef) return [];
  const out = git(['diff', '--name-only', '--diff-filter=ACMR', `${baseRef}...HEAD`]);
  if (!out) return [];
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && /^db\/.*_(postgres|sqlite)\.sql$/.test(l))
    .map((l) => path.join(REPO_ROOT, l))
    .filter((p) => fs.existsSync(p));
}

// ---------------------------------------------------------------------------
// Opt-out parsing
// ---------------------------------------------------------------------------

const OPT_OUT_RE =
  /--\s*migration-lint:\s*allow\s+([a-z_]+)(?:\s+reason\s*=\s*"([^"]*)")?/i;

function parseOptOuts(source) {
  const optOuts = new Map();
  const lines = source.split('\n');
  lines.forEach((line, idx) => {
    const m = line.match(OPT_OUT_RE);
    if (!m) return;
    const rule = m[1].toLowerCase();
    const reason = (m[2] || '').trim();
    if (!reason) {
      optOuts.set(rule, { line: idx + 1, reason: '', invalid: true });
    } else if (!optOuts.has(rule)) {
      optOuts.set(rule, { line: idx + 1, reason, invalid: false });
    }
  });
  return optOuts;
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function nodeName(node) {
  if (!node) return null;
  if (typeof node === 'string') return node;
  if (node.name) return node.name;
  if (node.schema && node.name) return `${node.schema}.${node.name}`;
  return null;
}

function tableName(node) {
  if (!node) return null;
  if (node.name) return node.name;
  if (node.table && node.table.name) return node.table.name;
  return null;
}

function columnName(node) {
  if (!node) return null;
  if (typeof node === 'string') return node;
  if (node.name) return node.name;
  return null;
}

function isNotNull(col) {
  if (!col) return false;
  if (col.constraints && Array.isArray(col.constraints)) {
    return col.constraints.some((c) => {
      const kind = (c.kind || c.type || '').toLowerCase();
      return kind === 'not null' || kind === 'notnull' || kind === 'not_null';
    });
  }
  if (col.notNull) return true;
  return false;
}

function hasDefault(col) {
  if (!col) return false;
  if (col.default !== undefined && col.default !== null) return true;
  if (col.constraints && Array.isArray(col.constraints)) {
    return col.constraints.some((c) => {
      const kind = (c.kind || c.type || '').toLowerCase();
      return kind === 'default' || kind === 'default_value';
    });
  }
  return false;
}

function isConcurrent(node) {
  if (!node) return false;
  if (node.concurrently === true) return true;
  if (node.concurrent === true) return true;
  return false;
}

function isIfExists(node) {
  if (!node) return false;
  if (node.ifExists === true) return true;
  if (node.if_exists === true) return true;
  return false;
}

function isIfNotExists(node) {
  if (!node) return false;
  if (node.ifNotExists === true) return true;
  if (node.if_not_exists === true) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Rule checks
// ---------------------------------------------------------------------------

function checkStatement(stmt, ctx) {
  const { report, largeTables, file } = ctx;
  if (!stmt || typeof stmt !== 'object') return;
  const type = stmt.type;

  // DROP TABLE
  if (type === 'drop table') {
    const name = tableName(stmt);
    if (!isIfExists(stmt)) {
      report(RULES.MISSING_IF_EXISTS, stmt._location, `DROP TABLE ${name || ''} without IF EXISTS`);
    }
    report(RULES.DROP_TABLE, stmt._location, `DROP TABLE ${name || ''}`);
    return;
  }

  // DROP COLUMN (ALTER TABLE ... DROP COLUMN)
  if (type === 'alter table') {
    const tbl = tableName(stmt);
    const changes = stmt.changes || [];
    for (const change of changes) {
      const action = change.action || change.kind || change.type || '';
      const actionLower = String(action).toLowerCase();

      if (actionLower === 'drop column' || actionLower === 'dropcolumn') {
        const col = columnName(change.column);
        if (!isIfExists(change)) {
          report(
            RULES.MISSING_IF_EXISTS,
            change._location || stmt._location,
            `DROP COLUMN ${col || ''} on ${tbl || ''} without IF EXISTS`
          );
        }
        report(
          RULES.DROP_COLUMN,
          change._location || stmt._location,
          `DROP COLUMN ${col || ''} on ${tbl || ''}`
        );
      } else if (actionLower === 'rename column' || actionLower === 'renamecolumn') {
        report(
          RULES.RENAME_COLUMN,
          change._location || stmt._location,
          `RENAME COLUMN on ${tbl || ''}`
        );
      } else if (actionLower === 'rename' || actionLower === 'rename table') {
        report(
          RULES.RENAME_TABLE,
          change._location || stmt._location,
          `RENAME TABLE ${tbl || ''}`
        );
      } else if (actionLower === 'add column' || actionLower === 'addcolumn') {
        const col = change.column || change;
        const colName = columnName(col);
        const notNull = isNotNull(col);
        const def = hasDefault(col);
        if (notNull && !def) {
          report(
            RULES.NOT_NULL_WITHOUT_DEFAULT,
            change._location || stmt._location,
            `ADD COLUMN ${colName || ''} NOT NULL without DEFAULT on ${tbl || ''}`
          );
          if (!ctx.hasBackfill) {
            report(
              RULES.NOT_NULL_WITHOUT_BACKFILL,
              change._location || stmt._location,
              `ADD COLUMN ${colName || ''} NOT NULL on ${tbl || ''} has no preceding backfill migration`
            );
          }
        }
      } else if (
        actionLower === 'set type' ||
        actionLower === 'alter column type' ||
        actionLower === 'settype' ||
        actionLower === 'type'
      ) {
        const col = columnName(change.column);
        report(
          RULES.TYPE_CHANGE,
          change._location || stmt._location,
          `ALTER COLUMN ${col || ''} TYPE on ${tbl || ''}`
        );
      } else if (actionLower === 'set not null' || actionLower === 'setnotnull') {
        const col = columnName(change.column);
        if (!ctx.hasBackfill) {
          report(
            RULES.NOT_NULL_WITHOUT_BACKFILL,
            change._location || stmt._location,
            `SET NOT NULL on ${tbl || ''}.${col || ''} has no preceding backfill migration`
          );
        }
      }
    }
    return;
  }

  // CREATE INDEX
  if (type === 'create index' || type === 'create index concurrently') {
    const tbl = tableName(stmt);
    const tblLower = (tbl || '').toLowerCase();
    if (!isIfNotExists(stmt)) {
      report(
        RULES.MISSING_IF_NOT_EXISTS,
        stmt._location,
        `CREATE INDEX on ${tbl || ''} without IF NOT EXISTS`
      );
    }
    if (largeTables.has(tblLower) && !isConcurrent(stmt)) {
      report(
        RULES.CREATE_INDEX_NOT_CONCURRENT,
        stmt._location,
        `CREATE INDEX on large table ${tbl || ''} without CONCURRENTLY`
      );
    }
    return;
  }

  // CREATE TABLE
  if (type === 'create table') {
    const name = tableName(stmt);
    if (!isIfNotExists(stmt)) {
      report(
        RULES.MISSING_IF_NOT_EXISTS,
        stmt._location,
        `CREATE TABLE ${name || ''} without IF NOT EXISTS`
      );
    }
    return;
  }

  // ALTER TABLE ... RENAME TO (table rename)
  if (type === 'rename table') {
    report(RULES.RENAME_TABLE, stmt._location, `RENAME TABLE ${tableName(stmt) || ''}`);
  }
}

// ---------------------------------------------------------------------------
// File linting
// ---------------------------------------------------------------------------

function lineFromLocation(source, location) {
  if (!location || typeof location !== 'object') return null;
  if (typeof location.start === 'number') {
    const before = source.slice(0, location.start);
    return before.split('\n').length;
  }
  if (typeof location.line === 'number') return location.line;
  return null;
}

function lintFile(file, config) {
  const source = fs.readFileSync(file, 'utf8');
  const optOuts = parseOptOuts(source);
  const violations = [];
  const rel = path.relative(REPO_ROOT, file);

  const report = (rule, location, message) => {
    const opt = optOuts.get(rule);
    if (opt && !opt.invalid) return;
    const line = lineFromLocation(source, location);
    violations.push({
      file: rel,
      line,
      rule,
      message,
      description: RULE_DESCRIPTIONS[rule] || '',
    });
  };

  // Detect a preceding backfill migration for NOT NULL rules.
  const baseName = path.basename(file);
  const match = baseName.match(/^(\d+)_/);
  const hasBackfill = Boolean(match && match[1] && /backfill/i.test(baseName));

  const parser = loadParser();
  if (!parser) {
    violations.push({
      file: rel,
      line: null,
      rule: 'parser_unavailable',
      message:
        'No SQL parser available. Install pgsql-ast-parser or libpg-query (npm install).',
      description: '',
    });
    return violations;
  }

  let ast;
  try {
    ast = parser.parse(source);
  } catch (err) {
    violations.push({
      file: rel,
      line: null,
      rule: 'parse_error',
      message: `Failed to parse SQL: ${err.message}`,
      description: '',
    });
    return violations;
  }

  const ctx = {
    report,
    largeTables: config.largeTables,
    file: rel,
    hasBackfill,
  };

  for (const stmt of ast) {
    checkStatement(stmt, ctx);
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  const config = loadConfig(opts);

  let files;
  if (opts.files.length > 0) {
    files = opts.files.map((f) => path.resolve(process.cwd(), f));
  } else if (opts.all) {
    files = listAllMigrations();
  } else {
    const baseRef = resolveBaseRef(opts.base);
    if (!baseRef) {
      process.stderr.write(
        'Could not resolve a base ref for --changed. Pass --base <ref> or use --all.\n'
      );
      process.exit(2);
    }
    files = listChangedMigrations(baseRef);
  }

  files = files.filter((f) => {
    const rel = path.relative(REPO_ROOT, f).toLowerCase();
    return !config.ignore.has(rel);
  });

  if (!opts.quiet) {
    process.stdout.write(
      `Linting ${files.length} migration file(s)${
        opts.all ? ' (full repo)' : opts.files.length ? '' : ' (changed)'
      }...\n`
    );
  }

  const allViolations = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    allViolations.push(...lintFile(file, config));
  }

  if (allViolations.length === 0) {
    process.stdout.write('Migration lint passed: no violations found.\n');
    process.exit(0);
  }

  for (const v of allViolations) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file;
    process.stdout.write(`${loc}  [${v.rule}]  ${v.message}\n`);
    if (v.description) {
      process.stdout.write(`    ${v.description}\n`);
    }
  }
  process.stdout.write(
    `\nMigration lint failed: ${allViolations.length} violation(s) found.\n` +
      'To opt out of a rule, add a reviewed comment:\n' +
      '  -- migration-lint: allow <rule> reason="..."\n'
  );
  process.exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  RULES,
  RULE_DESCRIPTIONS,
  parseOptOuts,
  lintFile,
  listAllMigrations,
  listChangedMigrations,
  resolveBaseRef,
  loadConfig,
  parseArgs,
};