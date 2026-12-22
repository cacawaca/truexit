import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/truexit.js', import.meta.url));
const env = { ...process.env, TRUEXIT_EXTRA: '', TRUEXIT_MODE: '' };
const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { input, encoding: 'utf8', env });
const hook = (command, args = [], tool = 'Bash') => {
  const { status, stdout, stderr } = run(['hook', ...args], JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } }));
  assert.equal(status, 0, stderr);
  return stdout ? JSON.parse(stdout).hookSpecificOutput : null;
};

test('check: exit codes', () => {
  assert.equal(run(['check', 'npm test']).status, 0);
  assert.equal(run(['check', 'npm test | tail']).status, 1);
  assert.equal(run(['check', '-'], 'npm test | tail\n').status, 1);
  assert.equal(run(['check', 'npm test | "']).status, 3);
  assert.equal(run([]).status, 2);
  assert.equal(run(['check', 'x', '--nope']).status, 2);
  assert.equal(JSON.parse(run(['check', '--json', 'npm test | tail']).stdout).fixed, 'set -o pipefail; npm test | tail');
});

test('hook: denies a masked check and hands over a fixed command', () => {
  const out = hook('npm test | tail -5');
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /set -o pipefail; npm test \| tail -5/);
});

test('hook: warnings and --note never decide on permission', () => {
  for (const out of [hook('npm test; echo done'), hook('npm test | tail', ['--note'])]) {
    assert.ok(out.additionalContext);
    assert.equal('permissionDecision' in out, false);
  }
  assert.equal(hook('npm test; echo done', ['--strict']).permissionDecision, 'deny');
});

test('hook: stays silent on safe commands, other tools and bad input', () => {
  assert.equal(hook('npm test'), null);
  assert.equal(hook('npm test | tail', [], 'PowerShell'), null);
  for (const input of ['', 'not json', '{}', 'null']) {
    const { status, stdout } = run(['hook'], input);
    assert.deepEqual([status, stdout], [0, '']);
  }
});

test('scan: counts masked checks and hidden failures, once per call', () => {
  const dir = mkdtempSync(join(tmpdir(), 'truexit-'));
  try {
    const call = (id, command) => JSON.stringify({ message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const result = (id, text, error = false) => JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: [{ type: 'text', text }] }] } });
    const lines = [
      call('1', 'npm test | tail'), result('1', 'Tests:       2 failed, 5 passed, 7 total'), // hidden failure
      call('2', 'npm test | tail'), result('2', 'Tests:       7 passed, 7 total'),           // masked, passed
      call('3', 'npm test'), result('3', 'Tests:       1 failed, 7 total', true),            // honest failure
      call('4', 'ls'), result('4', 'README.md'),
      'not json',
    ].join('\n');
    mkdirSync(join(dir, 'project', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'project', 'a.jsonl'), lines);
    writeFileSync(join(dir, 'project', 'subagents', 'resumed.jsonl'), lines);
    const { status, stdout } = run(['scan', '--json', '--dir', dir]);
    assert.equal(status, 0);
    const { commands, checks, masked, hiddenFailures, rules } = JSON.parse(stdout);
    assert.deepEqual({ commands, checks, masked, hiddenFailures, rules }, { commands: 4, checks: 3, masked: 2, hiddenFailures: 1, rules: { pipe: 2 } });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
