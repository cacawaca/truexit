import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { analyze } from './analyze.js';

// Deliberately narrow: summaries that only a failing run prints. Missing some
// failures is better than calling a passing run a failure.
const FAILURE = [
  /^\s*(?:Tests?|Test Suites|Test Files):?\s+(?:.*\s)?[1-9]\d* failed\b/m, // jest, vitest
  /^=+ .*\b[1-9]\d* (?:failed|errors?)\b.* =+$/m,                          // pytest
  /^\s*[1-9]\d* failing$/m,                                                // mocha
  /^(?:# |ℹ )fail [1-9]\d*$/m,                                             // node --test
  /^test result: FAILED\b/m, /^error: could not compile\b/m,               // cargo
  /^FAIL\t\S+/m,                                                           // go test
  /\berror TS\d+:/, /^Found [1-9]\d* errors?\b/m,                          // tsc, ruff, mypy
  /\berror (?:CS|MSB|NU)\d+:/, /^Build FAILED\.$/m,                        // dotnet
  /^(?:\[ERROR\] )?BUILD FAILURE$/m, /^BUILD FAILED\b/m,                   // maven, gradle
  /^✖ [1-9]\d* problems? \([1-9]\d* errors?/m,                             // eslint
  /^npm (?:ERR!|error) (?:code|Test failed|Lifecycle script)/m,
  /^make(?:\[\d+\])?: \*\*\* /m,
];

export const looksFailed = (text) => FAILURE.some((re) => re.test(text));
export const defaultDir = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');

async function transcripts(dir, since) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(entries
    .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
    .map(async (e) => {
      const path = join(e.parentPath ?? e.path, e.name);
      const info = await stat(path);
      return { path, size: info.size, mtime: info.mtimeMs };
    }));
  return files.filter((f) => f.mtime >= since);
}

const resultText = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => c?.text ?? '').join('\n') : '');

/** Reads Claude Code transcripts locally and counts checks with a hidden exit code. */
export async function scan({ dir = defaultDir(), days = 30, extra = [], concurrency = 8 } = {}) {
  const files = await transcripts(dir, Date.now() - days * 864e5);
  const seen = new Set(); // resumed sessions repeat earlier messages
  const report = {
    sessions: files.length, commands: 0, unparsed: 0, checks: 0, masked: 0, hiddenFailures: 0,
    rules: {}, hiddenBy: {}, examples: [],
  };

  const queue = [...files].sort((a, b) => b.size - a.size);
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) await scanFile(file.path);
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return report;

  async function scanFile(path) {
    const pending = new Map();
    const lines = createInterface({ input: createReadStream(path, { highWaterMark: 1 << 20 }), crlfDelay: Infinity });
    for await (const line of lines) {
      const isCall = line.includes('"name":"Bash"');
      if (!isCall && !(pending.size && line.includes('"tool_result"'))) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const blocks = entry?.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (block?.type === 'tool_use' && block.name === 'Bash') onCall(block, pending);
        else if (block?.type === 'tool_result' && pending.has(block.tool_use_id)) onResult(block, pending);
      }
    }
  }

  function onCall({ id, input }, pending) {
    if (typeof input?.command !== 'string' || seen.has(id)) return;
    seen.add(id);
    report.commands++;
    const { status, checks, findings } = analyze(input.command, { extra, fix: false });
    if (status === 'unparsed') report.unparsed++;
    if (!checks.length) return;
    report.checks++;
    if (status !== 'masked') return;
    report.masked++;
    for (const rule of new Set(findings.map((f) => f.rule))) report.rules[rule] = (report.rules[rule] ?? 0) + 1;
    if (!input.run_in_background) pending.set(id, { command: input.command, finding: findings[0] });
  }

  function onResult({ tool_use_id: id, is_error: isError, content }, pending) {
    const { command, finding } = pending.get(id);
    pending.delete(id);
    if (isError || !looksFailed(resultText(content))) return;
    report.hiddenFailures++;
    report.hiddenBy[finding.rule] = (report.hiddenBy[finding.rule] ?? 0) + 1;
    report.examples.push({ command, check: finding.check, rule: finding.rule });
  }
}
