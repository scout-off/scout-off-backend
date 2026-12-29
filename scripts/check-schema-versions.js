#!/usr/bin/env node
'use strict';

/**
 * Fails when a published event schema (schemas/events/<name>.vN.json) was
 * modified or removed relative to the base ref instead of adding a new version.
 *
 * Usage: node scripts/check-schema-versions.js [--base <ref>]   (default: origin/main)
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = 'schemas/events';

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Returns a problem description, or null when the change is allowed. */
function checkSchema(file, baseText, currentText) {
  const base = parse(baseText);
  // A base file that is not valid JSON was never usable, so repairing it is fine.
  if (base === undefined) return null;
  if (currentText === null) return `${file} was removed; published versions must stay available`;
  const current = parse(currentText);
  if (current === undefined) return `${file} is not valid JSON`;
  if (JSON.stringify(base) !== JSON.stringify(current)) {
    return `${file} was modified in place; publish the change as the next .vN.json instead`;
  }
  return null;
}

function main() {
  const i = process.argv.indexOf('--base');
  const ref = i === -1 ? 'origin/main' : process.argv[i + 1];
  // Compare with the merge base so schemas added to the base later do not count as removed.
  const base = git(['merge-base', ref, 'HEAD']).trim();
  const files = git(['ls-tree', '-r', '--name-only', base, '--', DIR])
    .split('\n')
    .filter((f) => f.endsWith('.json'));

  const problems = files
    .map((file) => {
      const full = path.join(ROOT, file);
      const current = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
      return checkSchema(file, git(['show', `${base}:${file}`]), current);
    })
    .filter(Boolean);

  if (problems.length > 0) {
    problems.forEach((p) => console.error(`[check-schema-versions] ${p}`));
    process.exit(1);
  }
  console.log(`[check-schema-versions] ${files.length} published schema(s) checked`);
}

if (require.main === module) main();

module.exports = { checkSchema };
