const fs = require('fs');
const path = require('path');

const WORKFLOWS_DIR = path.join(__dirname, '..', '.github', 'workflows');
const SHA_RE = /@[0-9a-f]{40}(?:\s|$|#)/;
const USES_RE = /^\s*(?:-\s*)?uses:\s*(.+?)\s*$/;

function isLocalAction(ref) {
  return ref.startsWith('./') || ref.startsWith('../');
}

function isDockerAction(ref) {
  return ref.startsWith('docker://');
}

function checkFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const violations = [];

  lines.forEach((line, index) => {
    const match = line.match(USES_RE);
    if (!match) return;

    const rawRef = match[1];
    // Strip trailing inline comment
    const ref = rawRef
      .split('#')[0]
      .trim()
      .replace(/^['"]|['"]$/g, '');

    if (!ref) return;
    if (isLocalAction(ref) || isDockerAction(ref)) return;

    if (!SHA_RE.test(ref)) {
      violations.push({
        file: path.relative(process.cwd(), filePath),
        line: index + 1,
        ref,
      });
    }
  });

  return violations;
}

function main() {
  if (!fs.existsSync(WORKFLOWS_DIR)) {
    console.error(`Workflows directory not found: ${WORKFLOWS_DIR}`);
    process.exit(1);
  }

  const entries = fs.readdirSync(WORKFLOWS_DIR).filter((name) => {
    return name.endsWith('.yml') || name.endsWith('.yaml');
  });

  const allViolations = [];
  for (const entry of entries) {
    const filePath = path.join(WORKFLOWS_DIR, entry);
    if (fs.statSync(filePath).isFile()) {
      allViolations.push(...checkFile(filePath));
    }
  }

  if (allViolations.length > 0) {
    console.error('Found GitHub Actions references not pinned to a full 40-character commit SHA:');
    for (const v of allViolations) {
      console.error(`  ${v.file}:${v.line}  uses: ${v.ref}`);
    }
    console.error('');
    console.error('Pin every action to a full commit SHA with a version comment, e.g.:');
    console.error('  uses: actions/checkout@<40-char-sha> # v4.1.1');
    console.error('See CONTRIBUTING.md for the pinning policy.');
    process.exit(1);
  }

  console.log(
    `All GitHub Actions references in ${entries.length} workflow file(s) are pinned to full commit SHAs.`,
  );
}

main();
