#!/usr/bin/env node
'use strict';

/**
 * CI drift check between event symbols emitted by the Soroban contracts and
 * the backend's CONTRACT_EVENT_TYPES / decoder handling.
 *
 * Usage:
 *   node scripts/check-contract-event-drift.cjs [--json] [--root <dir>]
 *
 * Exit codes:
 *   0 - no unexplained drift
 *   1 - unexplained drift detected (or configuration error)
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_ROOT = path.resolve(__dirname, '..');
const ALLOWLIST_REL = path.join('contracts', 'event-drift-allowlist.json');
const TYPES_REL = path.join('src', 'types', 'index.ts');
const DECODE_REL = path.join('src', 'services', 'indexer', 'decode.ts');

/**
 * Recursively collect all `.rs` files under a directory.
 * @param {string} dir
 * @returns {string[]}
 */
function collectRustFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'target' || entry.name === 'node_modules' || entry.name === '.git')
        continue;
      out.push(...collectRustFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.rs')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strip Rust comments so commented-out publishes/symbols are ignored.
 * Preserves string literals (naively, but sufficient for our purposes).
 * @param {string} src
 * @returns {string}
 */
function stripRustComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let inString = false;
  let inChar = false;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (inString) {
      out += c;
      if (c === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i += 1;
      continue;
    }
    if (inChar) {
      out += c;
      if (c === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (c === "'") inChar = false;
      i += 1;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i += 1;
      continue;
    }
    if (c === "'") {
      // Could be a lifetime ('a) or a char literal. Only treat as char literal
      // when it looks like one: 'x' or '\x'.
      if (next === '\\' || (next !== undefined && src[i + 2] === "'")) {
        inChar = true;
      }
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      // line comment
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      // block comment (nested)
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Find the matching closing paren for an opening paren at `openIdx`.
 * Returns the index of the closing paren, or -1.
 * @param {string} src
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingParen(src, openIdx) {
  let depth = 0;
  let inString = false;
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    if (inString) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Split a top-level comma-separated argument list, respecting nesting and strings.
 * @param {string} args
 * @returns {string[]}
 */
function splitTopLevelArgs(args) {
  const parts = [];
  let depth = 0;
  let inString = false;
  let current = '';
  for (let i = 0; i < args.length; i += 1) {
    const c = args[i];
    if (inString) {
      current += c;
      if (c === '\\' && i + 1 < args.length) {
        current += args[i + 1];
        i += 1;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      current += c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{' || c === '<') depth += 1;
    else if (c === ')' || c === ']' || c === '}' || c === '>') depth -= 1;
    if (c === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += c;
  }
  if (current.trim().length > 0) parts.push(current.trim());
  return parts;
}

/**
 * Extract the symbol name from an expression that is either
 *   Symbol::new(&env, "name")
 *   symbol_short!("name")
 *   Symbol::new(&env, "name", ...)  (extra args ignored)
 * Returns null if the expression is not a literal symbol.
 * @param {string} expr
 * @returns {string|null}
 */
function extractSymbolLiteral(expr) {
  const trimmed = expr.trim();
  const shortMatch = /^(?:soroban_sdk::)?symbol_short!\s*\(\s*"([^"]*)"\s*\)$/.exec(trimmed);
  if (shortMatch) return shortMatch[1];
  const newMatch =
    /^(?:soroban_sdk::)?Symbol::new\s*\(\s*&?\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*"([^"]*)"/.exec(
      trimmed,
    );
  if (newMatch) return newMatch[1];
  return null;
}

/**
 * Extract all event topic symbols emitted via `env.events().publish(...)`
 * from a single Rust source string.
 *
 * The first argument to `publish` is the topics tuple; the first element of
 * that tuple is the event symbol. We handle both `(sym,)` and `(sym, other)`
 * and a bare `sym` (single-topic publish).
 *
 * @param {string} source
 * @returns {string[]} unique symbol names in source order
 */
function extractEmittedSymbols(source) {
  const cleaned = stripRustComments(source);
  const symbols = [];
  const seen = new Set();
  const publishRe = /\.events\s*\(\s*\)\s*\.\s*publish\s*\(/g;
  let match;
  while ((match = publishRe.exec(cleaned)) !== null) {
    const openIdx = cleaned.indexOf('(', match.index + match[0].length - 1);
    if (openIdx === -1) continue;
    const closeIdx = findMatchingParen(cleaned, openIdx);
    if (closeIdx === -1) continue;
    const argsStr = cleaned.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelArgs(argsStr);
    if (args.length === 0) continue;
    let topicsExpr = args[0].trim();
    // Strip a leading `&` if topics are passed by reference.
    if (topicsExpr.startsWith('&')) topicsExpr = topicsExpr.slice(1).trim();
    // If it's a tuple, take the first element.
    if (topicsExpr.startsWith('(') && topicsExpr.endsWith(')')) {
      const inner = topicsExpr.slice(1, -1);
      const tupleParts = splitTopLevelArgs(inner);
      if (tupleParts.length === 0) continue;
      topicsExpr = tupleParts[0].trim();
    }
    const sym = extractSymbolLiteral(topicsExpr);
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      symbols.push(sym);
    }
  }
  return symbols;
}

/**
 * Extract emitted symbols from all contract Rust files under `root`.
 * @param {string} root
 * @returns {{ symbols: string[], byFile: Record<string, string[]> }}
 */
function extractAllEmittedSymbols(root) {
  const contractsDir = path.join(root, 'contracts');
  const files = collectRustFiles(contractsDir);
  const byFile = {};
  const all = new Set();
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const syms = extractEmittedSymbols(src);
    if (syms.length > 0) {
      byFile[path.relative(root, file)] = syms;
      for (const s of syms) all.add(s);
    }
  }
  return { symbols: Array.from(all).sort(), byFile };
}

/**
 * Parse CONTRACT_EVENT_TYPES from src/types/index.ts.
 * Handles `export const CONTRACT_EVENT_TYPES = [ ... ] as const;` and
 * `new Set([...])` forms, with single or double quotes.
 * @param {string} source
 * @returns {string[]}
 */
function parseContractEventTypes(source) {
  const cleaned = stripTsComments(source);
  const declRe = /CONTRACT_EVENT_TYPES\s*(?::[^=]+)?=\s*/;
  const m = declRe.exec(cleaned);
  if (!m) return [];
  let idx = m.index + m[0].length;
  // Skip whitespace
  while (idx < cleaned.length && /\s/.test(cleaned[idx])) idx += 1;
  // Optional `new Set(` wrapper
  let endMarker = ']';
  if (cleaned.startsWith('new Set', idx)) {
    const paren = cleaned.indexOf('(', idx);
    if (paren !== -1) idx = paren + 1;
    while (idx < cleaned.length && /\s/.test(cleaned[idx])) idx += 1;
  }
  if (cleaned[idx] !== '[') return [];
  const close = findMatchingBracket(cleaned, idx);
  if (close === -1) return [];
  const body = cleaned.slice(idx + 1, close);
  const values = [];
  const strRe = /['"]([^'"]+)['"]/g;
  let sm;
  while ((sm = strRe.exec(body)) !== null) values.push(sm[1]);
  return values;
}

/**
 * Strip TS/JS comments (line and block) while preserving strings.
 * @param {string} src
 * @returns {string}
 */
function stripTsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let inString = null;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (inString) {
      out += c;
      if (c === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (c === inString) inString = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inString = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Find matching `]` for `[` at openIdx.
 * @param {string} src
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingBracket(src, openIdx) {
  let depth = 0;
  let inString = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    if (inString) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inString = c;
      continue;
    }
    if (c === '[') depth += 1;
    else if (c === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parse `typeAliases` from src/services/indexer/decode.ts.
 * Supports object literal forms:
 *   export const typeAliases = { foo: 'bar', ... } as const;
 *   const typeAliases: Record<string, string> = { ... };
 * Returns a map of alias -> canonical name.
 * @param {string} source
 * @returns {Record<string, string>}
 */
function parseTypeAliases(source) {
  const cleaned = stripTsComments(source);
  const declRe = /typeAliases\s*(?::[^=]+)?=\s*\{/;
  const m = declRe.exec(cleaned);
  if (!m) return {};
  const openIdx = cleaned.indexOf('{', m.index + m[0].length - 1);
  if (openIdx === -1) return {};
  const closeIdx = findMatchingBrace(cleaned, openIdx);
  if (closeIdx === -1) return {};
  const body = cleaned.slice(openIdx + 1, closeIdx);
  const aliases = {};
  const entryRe = /(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*:\s*['"]([^'"]+)['"]/g;
  let em;
  while ((em = entryRe.exec(body)) !== null) {
    const key = em[1] || em[2];
    aliases[key] = em[3];
  }
  return aliases;
}

/**
 * Find matching `}` for `{` at openIdx.
 * @param {string} src
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingBrace(src, openIdx) {
  let depth = 0;
  let inString = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    if (inString) {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      inString = c;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Resolve an emitted symbol through backend aliases.
 * @param {string} symbol
 * @param {Record<string, string>} aliases
 * @returns {string}
 */
function resolveAlias(symbol, aliases) {
  let current = symbol;
  const seen = new Set();
  while (aliases[current] && !seen.has(current)) {
    seen.add(current);
    current = aliases[current];
  }
  return current;
}

/**
 * Load the allow-list file. Returns `{ entries: { [name]: reason } }`.
 * Accepts either:
 *   { "emittedButUnknown": { "name": "reason" }, "knownButNeverEmitted": { "name": "reason" } }
 * or a flat map `{ "name": "reason" }` (applied to both directions).
 * @param {string} root
 * @returns {{ emittedButUnknown: Record<string,string>, knownButNeverEmitted: Record<string,string> }}
 */
function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_REL);
  const empty = { emittedButUnknown: {}, knownButNeverEmitted: {} };
  if (!fs.existsSync(file)) return empty;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse allow-list ${file}: ${err.message}`);
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.emittedButUnknown || parsed.knownButNeverEmitted) {
      return {
        emittedButUnknown: parsed.emittedButUnknown || {},
        knownButNeverEmitted: parsed.knownButNeverEmitted || {},
      };
    }
    // Flat map: apply to both directions.
    return { emittedButUnknown: parsed, knownButNeverEmitted: parsed };
  }
  return empty;
}

/**
 * Compute drift between emitted symbols and known backend event types.
 * @param {string[]} emitted
 * @param {string[]} known
 * @param {Record<string,string>} aliases
 * @returns {{ emittedButUnknown: string[], knownButNeverEmitted: string[] }}
 */
function computeDrift(emitted, known, aliases) {
  const knownSet = new Set(known);
  const resolvedEmitted = new Set();
  for (const sym of emitted) {
    resolvedEmitted.add(resolveAlias(sym, aliases));
  }
  const emittedButUnknown = [];
  for (const sym of resolvedEmitted) {
    if (!knownSet.has(sym)) emittedButUnknown.push(sym);
  }
  const knownButNeverEmitted = [];
  for (const k of known) {
    if (!resolvedEmitted.has(k)) knownButNeverEmitted.push(k);
  }
  emittedButUnknown.sort();
  knownButNeverEmitted.sort();
  return { emittedButUnknown, knownButNeverEmitted };
}

/**
 * Filter drift against the allow-list, returning unexplained items.
 * @param {{ emittedButUnknown: string[], knownButNeverEmitted: string[] }} drift
 * @param {{ emittedButUnknown: Record<string,string>, knownButNeverEmitted: Record<string,string> }} allowlist
 * @returns {{ unexplainedEmitted: string[], unexplainedKnown: string[], staleAllowlist: string[] }}
 */
function applyAllowlist(drift, allowlist) {
  const unexplainedEmitted = drift.emittedButUnknown.filter(
    (s) => !Object.prototype.hasOwnProperty.call(allowlist.emittedButUnknown, s),
  );
  const unexplainedKnown = drift.knownButNeverEmitted.filter(
    (s) => !Object.prototype.hasOwnProperty.call(allowlist.knownButNeverEmitted, s),
  );
  const staleAllowlist = [];
  for (const s of Object.keys(allowlist.emittedButUnknown)) {
    if (!drift.emittedButUnknown.includes(s)) staleAllowlist.push(`emittedButUnknown:${s}`);
  }
  for (const s of Object.keys(allowlist.knownButNeverEmitted)) {
    if (!drift.knownButNeverEmitted.includes(s)) staleAllowlist.push(`knownButNeverEmitted:${s}`);
  }
  return { unexplainedEmitted, unexplainedKnown, staleAllowlist };
}

/**
 * Run the full drift check against a repository root.
 * @param {string} root
 * @returns {{
 *   emitted: string[],
 *   known: string[],
 *   aliases: Record<string,string>,
 *   drift: { emittedButUnknown: string[], knownButNeverEmitted: string[] },
 *   allowlist: { emittedButUnknown: Record<string,string>, knownButNeverEmitted: Record<string,string> },
 *   unexplainedEmitted: string[],
 *   unexplainedKnown: string[],
 *   staleAllowlist: string[],
 *   ok: boolean,
 * }}
 */
function runCheck(root) {
  const { symbols: emitted } = extractAllEmittedSymbols(root);
  const typesPath = path.join(root, TYPES_REL);
  const decodePath = path.join(root, DECODE_REL);
  const typesSrc = fs.existsSync(typesPath) ? fs.readFileSync(typesPath, 'utf8') : '';
  const decodeSrc = fs.existsSync(decodePath) ? fs.readFileSync(decodePath, 'utf8') : '';
  const known = parseContractEventTypes(typesSrc);
  const aliases = parseTypeAliases(decodeSrc);
  const drift = computeDrift(emitted, known, aliases);
  const allowlist = loadAllowlist(root);
  const { unexplainedEmitted, unexplainedKnown, staleAllowlist } = applyAllowlist(drift, allowlist);
  const ok = unexplainedEmitted.length === 0 && unexplainedKnown.length === 0;
  return {
    emitted,
    known,
    aliases,
    drift,
    allowlist,
    unexplainedEmitted,
    unexplainedKnown,
    staleAllowlist,
    ok,
  };
}

/**
 * Format a human-readable report.
 * @param {ReturnType<typeof runCheck>} result
 * @returns {string}
 */
function formatReport(result) {
  const lines = [];
  lines.push('Contract event drift check');
  lines.push('==========================');
  lines.push(`Emitted symbols: ${result.emitted.length}`);
  lines.push(`Known CONTRACT_EVENT_TYPES: ${result.known.length}`);
  lines.push(`Aliases resolved: ${Object.keys(result.aliases).length}`);
  lines.push('');

  lines.push('Emitted but unknown to CONTRACT_EVENT_TYPES:');
  if (result.drift.emittedButUnknown.length === 0) {
    lines.push('  (none)');
  } else {
    for (const s of result.drift.emittedButUnknown) {
      const allowed = Object.prototype.hasOwnProperty.call(result.allowlist.emittedButUnknown, s);
      const reason = allowed
        ? ` [allowlisted: ${result.allowlist.emittedButUnknown[s]}]`
        : ' [UNEXPLAINED]';
      lines.push(`  - ${s}${reason}`);
    }
  }
  lines.push('');

  lines.push('Known but never emitted:');
  if (result.drift.knownButNeverEmitted.length === 0) {
    lines.push('  (none)');
  } else {
    for (const s of result.drift.knownButNeverEmitted) {
      const allowed = Object.prototype.hasOwnProperty.call(
        result.allowlist.knownButNeverEmitted,
        s,
      );
      const reason = allowed
        ? ` [allowlisted: ${result.allowlist.knownButNeverEmitted[s]}]`
        : ' [UNEXPLAINED]';
      lines.push(`  - ${s}${reason}`);
    }
  }
  lines.push('');

  if (result.staleAllowlist.length > 0) {
    lines.push('Stale allow-list entries (no longer drifting; consider removing):');
    for (const s of result.staleAllowlist) lines.push(`  - ${s}`);
    lines.push('');
  }

  if (result.ok) {
    lines.push('OK: no unexplained drift.');
  } else {
    lines.push('FAIL: unexplained drift detected.');
    if (result.unexplainedEmitted.length > 0) {
      lines.push(`  Unexplained emitted-but-unknown: ${result.unexplainedEmitted.join(', ')}`);
    }
    if (result.unexplainedKnown.length > 0) {
      lines.push(`  Unexplained known-but-never-emitted: ${result.unexplainedKnown.join(', ')}`);
    }
    lines.push('');
    lines.push(`Add reviewed entries with reasons to ${ALLOWLIST_REL}, or fix the drift.`);
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const args = { json: false, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--root' && i + 1 < argv.length) {
      args.root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (a.startsWith('--root=')) {
      args.root = path.resolve(a.slice('--root='.length));
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = runCheck(args.root);
  } catch (err) {
    console.error(`Error running drift check: ${err.message}`);
    process.exit(1);
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatReport(result));
  }
  process.exit(result.ok ? 0 : 1);
}

module.exports = {
  collectRustFiles,
  stripRustComments,
  extractSymbolLiteral,
  extractEmittedSymbols,
  extractAllEmittedSymbols,
  parseContractEventTypes,
  parseTypeAliases,
  resolveAlias,
  computeDrift,
  applyAllowlist,
  loadAllowlist,
  runCheck,
  formatReport,
};

if (require.main === module) {
  main();
}
