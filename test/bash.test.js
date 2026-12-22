// Compares verdicts and fixes with what a real bash does. `npm` is a stub whose
// exit code we choose; everything else succeeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze } from '../src/analyze.js';

const BASH = process.env.TRUEXIT_TEST_SHELL
  ?? (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash');
const major = Number(spawnSync(BASH, ['-c', 'echo $BASH_VERSINFO'], { encoding: 'utf8' }).stdout);
const skip = major ? false : 'bash not found';
// macOS ships bash 3.2, which has no `|&` and, unlike newer versions, still obeys
// `set -e` in an eval inside an && list, so there is nothing to repair there.
const supported = (command) => major >= 4 || !/\|&|^set -e;/.test(command);
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** Runs commands in a few parallel shells; resolves to [{code, out}] in order. */
async function runAll(commands, npmExit, stubs = '') {
  const size = Math.ceil(commands.length / 6);
  const chunks = [];
  for (let i = 0; i < commands.length; i += size) chunks.push(commands.slice(i, i + size));
  return (await Promise.all(chunks.map((chunk) => runChunk(chunk, npmExit, stubs)))).flat();
}

function runChunk(commands, npmExit, stubs) {
  const script = [
    `npm() { echo "line one"; echo "FAIL two" >&2; echo "line three"; return ${npmExit}; }`,
    stubs,
    // Same shape as the Claude Code Bash tool: eval in a non-final && position.
    ...commands.map((c) => `out=$( true && eval ${quote(c)} 2>&1 && : ); printf '%s\\0%s\\0' "$?" "$out"`),
  ].join('\n');
  return new Promise((resolve, reject) => {
    const child = spawn(BASH, ['-s']);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', reject).on('close', () => {
      const parts = stdout.split('\0');
      if (parts.length !== commands.length * 2 + 1) return reject(new Error(`shell stopped early: ${stderr}`));
      return resolve(commands.map((_, i) => ({ code: Number(parts[2 * i]), out: parts[2 * i + 1] })));
    });
    child.stdin.end(script);
  });
}

test('fixed commands report the real result and print the same output', { skip }, async () => {
  const commands = [
    'npm test | tail -1', 'npm test 2>&1 | tail -1', 'npm test |& tail -2', 'npm test 2>&1 | sort | tail -1',
    'npm test 2>&1 | grep FAIL', 'npm test 2>&1 | grep nothing-matches', 'npm test |& grep FAIL | head -1',
    'npm test 2>&1 | head -1', 'npm test 2>&1 | sed -n 1p', 'npm test 2>&1 | sed 1q',
    'cd / && npm test 2>&1 | head -1 && echo next', '(cd / && npm test) 2>&1 | tail -1',
    'seq 100000 | head -1; npm test | tail -1',
    'npm test || true', 'npm test || : && echo after', 'npm test && echo PASS || echo BAD',
    'npm test; echo done', 'npm test\necho done\n', 'npm run lint; npm test; echo done', 'npm test | tail -1; echo done',
    'npm test | grep line; echo done', 'out=$(npm test 2>&1); echo "$out" | tail -1', 'T="npm test"; $T | tail -1',
    'set -e; npm test; echo done', 'if true; then npm test | tail -1; fi', 'npm test > /dev/null 2>&1; echo done',
    'npm test; cat <<X\nhello\nX', 'npm test || true; echo done', 'x=$(npm test | tail -1); echo "$x"',
  ].filter(supported);
  const fixed = commands.map((c) => {
    const result = analyze(c);
    assert.equal(result.status, 'masked', c);
    assert.ok(result.fixed, `no fix for ${c}`);
    assert.equal(analyze(result.fixed).status, 'ok', result.fixed);
    return result.fixed;
  });
  const [failing, passing] = await Promise.all([3, 0].map((code) => runAll([...commands, ...fixed], code)));
  commands.forEach((command, i) => {
    const j = i + commands.length;
    assert.notEqual(failing[j].code, 0, `failure still hidden: ${fixed[i]}`);
    assert.equal(passing[j].code, 0, `passing run now fails: ${fixed[i]}`);
    // The fix may stop an `a && b` chain after a failure; that is the point of it.
    if (!/&&/.test(command)) assert.equal(failing[j].out, failing[i].out, `output changed: ${fixed[i]}`);
    assert.equal(passing[j].out, passing[i].out, `output changed: ${fixed[i]}`);
  });
});

// Small deterministic generator (LCG), so a failure is reproducible.
function generate(count, seed = Number(process.env.TRUEXIT_TEST_SEED ?? 20261222)) {
  let s = seed;
  const pick = (list) => { s = (s * 1103515245 + 12345) % 2147483648; return list[Math.floor((s / 2147483648) * list.length)]; };
  const wrap = [
    (c) => `${c} | drain`, (c) => `${c} |& drain -5`, (c) => `${c} | tail`, (c) => `${c} || exit 5`, (c) => `true | ${c}`, (c) => `${c} && ok`, (c) => `ok && ${c}`, (c) => `ok; ${c}`,
    (c) => `${c}; ok`, (c) => `${c}\nok`, (c) => `${c} || true`, (c) => `${c} || echo bad`, (c) => `${c} || false`, (c) => `${c} || (exit 4)`,
    (c) => `( ${c} )`, (c) => `{ ${c}; }`, (c) => `set -o pipefail; ${c}`, (c) => `if ok; then ${c}; fi`, (c) => `x=$( ${c} )`, (c) => `${c} > /dev/null`,
  ];
  return Array.from({ length: count }, () => {
    let command = 'npm test';
    for (let depth = pick([1, 2, 3, 4]); depth > 0; depth--) {
      const next = pick(wrap)(command);
      // Grouping keeps the text syntactically valid and the check in one place.
      command = pick([next, `{ ${next}; }`, `( ${next} )`]); // spaces: `((` would be arithmetic
    }
    return command;
  });
}

test('verdicts and fixes match bash on generated commands', { skip }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'truexit-')).replaceAll('\\', '/');
  t.after(() => rmSync(dir, { recursive: true }));
  const commands = [...new Set(generate(260))].filter(supported);
  // mktemp and rm without a new process: the slow part, already covered above.
  const stubs = `mktemp() { echo "${dir}/$BASHPID-$RANDOM$RANDOM"; }\nrm() { :; }\n` + 'ok() { return 0; }\ndrain() { while read -r _; do :; done; return 0; }\ntail() { drain; }';
  const repaired = commands.map((c) => [c, analyze(c).fixed]).filter(([, fixed]) => fixed);
  const [results, failing, passing] = await Promise.all([
    runAll(commands, 3, stubs), runAll(repaired.map(([, f]) => f), 3, stubs), runAll(repaired.map(([, f]) => f), 0, stubs),
  ]);
  const problems = [];
  let masked = 0;
  commands.forEach((command, i) => {
    const { status } = analyze(command);
    if (status === 'masked') masked++;
    const expected = results[i].code === 0 ? 'masked' : 'ok';
    if (status !== expected) problems.push(`said ${status}, bash exited ${results[i].code}: ${command}`);
  });
  repaired.forEach(([command, fixed], i) => {
    if (failing[i].code === 0) problems.push(`failure still hidden: ${command}  =>  ${fixed}`);
    if (passing[i].code !== 0) problems.push(`passing run now fails: ${command}  =>  ${fixed}`);
  });
  assert.equal(problems.join('\n'), '');
  assert.ok(masked > 50 && commands.length - masked > 20, `one-sided sample: ${masked}/${commands.length}`);
  assert.ok(repaired.length > masked * 0.8, `only ${repaired.length} of ${masked} could be fixed`);
});
