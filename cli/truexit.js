#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { analyze } from '../src/analyze.js';

const USAGE = `truexit - find shell commands whose exit code hides a failed check

Usage:
  truexit check "<command>"   explain what a command hides, and print a fixed one
  truexit check -             the same, reading the command from stdin
  truexit scan                count hidden failures in your Claude Code history
  truexit hook                Claude Code PreToolUse hook (reads JSON on stdin)

Options:
  --extra <prefix>   treat commands starting with <prefix> as checks (repeatable)
  --json             machine-readable output (check, scan)
  --errexit          check: assume \`set -e\` works, as it does in a script
  --days <n>         scan: only sessions changed in the last n days (default 30)
  --dir <path>       scan: transcript folder (default ~/.claude/projects)
  --examples <n>     scan: how many hidden failures to print (default 3)
  --note             hook: warn Claude instead of blocking the command
  --strict           hook: also block warnings, not only errors
  --version, --help

Exit codes of \`check\`: 0 nothing hidden, 1 a failure would be hidden,
2 bad usage, 3 the command could not be parsed.
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      extra: { type: 'string', multiple: true, default: [] },
      json: { type: 'boolean' }, errexit: { type: 'boolean' },
      days: { type: 'string', default: '30' }, dir: { type: 'string' }, examples: { type: 'string', default: '3' },
      note: { type: 'boolean' }, strict: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  });
  const extra = [...values.extra, ...(process.env.TRUEXIT_EXTRA ?? '').split(',').map((s) => s.trim()).filter(Boolean)];
  const [verb, ...rest] = positionals;

  if (values.version) {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  if (values.help) { process.stdout.write(USAGE); return 0; }
  if (verb === 'check' && rest.length === 1) return check(rest[0] === '-' ? readFileSync(0, 'utf8') : rest[0], values, extra);
  if (verb === 'scan' && !rest.length) return runScan(values, extra);
  process.stderr.write(USAGE);
  return 2;
}

function check(command, { json, errexit }, extra) {
  const result = analyze(command.replace(/\r?\n$/, ''), { extra, errexit });
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (result.status === 'unparsed') console.log('? Could not parse this command, so it was not checked.');
  else if (result.status === 'ignored') console.log('- Skipped: marked with "truexit: ignore".');
  else if (result.status === 'ok') {
    console.log(result.checks.length ? `✓ Nothing hides a failure of ${[...new Set(result.checks)].join(', ')}.` : '✓ No test, build or lint command found.');
  } else {
    for (const f of result.findings) console.log(`${f.severity === 'error' ? '✗' : '!'} [${f.rule}] ${f.message}`);
    if (result.fixed) console.log(`\nFixed:\n  ${result.fixed}`);
  }
  return { ok: 0, ignored: 0, masked: 1, unparsed: 3 }[result.status];
}

async function runScan(values, extra) {
  const days = Number(values.days);
  const examples = Number(values.examples);
  if (!(days > 0) || !(examples >= 0)) { console.error('--days and --examples must be numbers.'); return 2; }
  const { scan, defaultDir } = await import('../src/scan.js');
  const dir = values.dir ?? defaultDir();
  let report;
  try {
    report = await scan({ dir, days, extra });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    console.error(`No transcripts found in ${dir}`);
    return 2;
  }
  if (values.json) { console.log(JSON.stringify(report, null, 2)); return 0; }

  const share = (n, of) => (of ? `${Math.round((100 * n) / of)}%` : '-');
  console.log(`Last ${days} days, ${report.sessions} transcripts, ${report.commands} Bash commands (${report.unparsed} not parsed)

  Test, build and lint commands      ${report.checks}
  ...whose exit code could lie       ${report.masked}  (${share(report.masked, report.checks)})
  ...that failed but reported exit 0 ${report.hiddenFailures}`);
  const rules = Object.entries(report.rules).sort((a, b) => b[1] - a[1]);
  if (rules.length) console.log(`\n  By cause: ${rules.map(([rule, n]) => `${rule} ${n}`).join(', ')}`);
  for (const { command, rule } of report.examples.slice(0, examples)) {
    const line = command.replace(/\s+/g, ' ');
    console.log(`\n  [${rule}] ${line.length > 160 ? `${line.slice(0, 157)}...` : line}`);
  }
  return 0;
}

// The hook must never break a session: on any problem it stays silent.
async function hook() {
  try {
    const { preToolUse } = await import('../src/hook.js');
    const args = process.argv.slice(3);
    const extra = args.flatMap((a, i) => (args[i - 1] === '--extra' ? [a] : a.startsWith('--extra=') ? [a.slice(8)] : []));
    extra.push(...(process.env.TRUEXIT_EXTRA ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    const result = preToolUse(JSON.parse(readFileSync(0, 'utf8')), {
      mode: args.includes('--note') || process.env.TRUEXIT_MODE === 'note' ? 'note' : 'deny',
      strict: args.includes('--strict'),
      extra,
    });
    if (result) process.stdout.write(JSON.stringify(result));
  } catch (error) {
    if (process.env.TRUEXIT_DEBUG) console.error(error);
  }
  return 0;
}

try {
  process.exitCode = process.argv[2] === 'hook' ? await hook() : await main();
} catch (error) {
  console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? `${error.message}\n\n${USAGE}` : error);
  process.exitCode = 2;
}
