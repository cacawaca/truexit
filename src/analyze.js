import { parse, ShellSyntaxError } from './shell.js';
import { checkLabel } from './checks.js';

export const IGNORE_MARKER = /#\s*truexit:\s*ignore\b/;

// Consumers that read all of their input and exit 0, so `pipefail` reports the
// producer's status. `head` and `grep` are left out on purpose: head closes the
// pipe early (the producer dies with 141) and grep exits 1 when nothing matches.
const DRAINING = new Set(['tail', 'tee', 'cat', 'sort', 'uniq', 'wc', 'tr', 'cut', 'nl', 'column', 'fold', 'rev', 'tac']);

/**
 * Finds checks (tests, builds, linters) whose failure would not reach the exit
 * code of `command`.
 *
 * @param {string} command
 * @param {{ extra?: string[], errexit?: boolean, fix?: boolean }} [options]
 *   extra:   more command prefixes to treat as checks
 *   errexit: whether `set -e` works. It does in a script; it does not in the
 *            Claude Code Bash tool, which runs commands inside an `&&` list.
 * @returns {{ status: 'ok'|'masked'|'ignored'|'unparsed', checks: string[],
 *             findings: object[], fixed: string|null }}
 */
export function analyze(command, options = {}) {
  if (IGNORE_MARKER.test(command)) return { status: 'ignored', checks: [], findings: [], fixed: null };
  let run;
  try {
    run = inspect(command, options);
  } catch (error) {
    if (error instanceof ShellSyntaxError || error instanceof RangeError) {
      return { status: 'unparsed', checks: [], findings: [], fixed: null };
    }
    throw error;
  }
  const findings = run.findings.map(({ rule, severity, check, by, start, end, setE }) => ({
    rule, severity, check, by, start, end, message: describe({ rule, check, by, setE }),
  }));
  const fixed = findings.length && options.fix !== false ? repair(command, options, run) : null;
  return { status: findings.length ? 'masked' : 'ok', checks: run.checks, findings, fixed };
}

function inspect(src, options) {
  const inspector = new Inspector(options);
  const state = { pipefail: false, errexit: false, errexitWorks: options.errexit ?? false, vars: {} };
  inspector.list(parse(src), { src, base: 0, state, masked: null, shell: null, fixable: true });
  return inspector;
}

class Inspector {
  constructor(options) {
    this.extra = options.extra ?? [];
    this.findings = [];
    this.checks = [];
    this.pipelines = [];
  }

  // ctx.masked: null when a failure here reaches the final exit code, otherwise
  // the reason why it does not. ctx.shell: the same for the whole (sub)shell we
  // are in, which is where `|| exit 1` takes a failure.
  list(list, ctx) {
    const states = [];
    list.items.forEach((item, index) => {
      states.push({ ...ctx.state });
      const next = list.items[index + 1];
      let masked = ctx.masked;
      if (next && !isBareExit(next) && !(ctx.state.errexit && ctx.state.errexitWorks)) {
        masked = readsStatus(ctx.src, next) ? null : {
          rule: 'sequence',
          severity: redirectsStdout(item) ? 'error' : 'warn',
          by: firstWord(next) ?? 'the next command',
          setE: ctx.state.errexit,
          list, states, ctx: { ...ctx },
        };
      }
      const pipestatus = next && /PIPESTATUS|pipestatus/.test(ctx.src.slice(next.start, next.end));
      this.chain(item, { ...ctx, masked, pipestatus });
    });
  }

  chain(chain, ctx) {
    if (chain.background) return;
    chain.pipelines.forEach((pipeline, i) => {
      const nextOr = (from) => chain.ops.findIndex((op, n) => n >= from && op === '||');
      let { masked } = ctx;
      for (let k = nextOr(i), done = false; k !== -1 && !done; k = nextOr(k + 1)) {
        const fallback = chain.pipelines[k + 1];
        const kind = fallbackKind(fallback, ctx.src, ctx.state.pipefail);
        done = kind !== 'other'; // it may fail too, and reach the next `||`
        if (kind === 'exits') masked = ctx.shell;
        else if (kind === 'handled') masked = null;
        else if (kind === 'swallows' || kind === 'prints') {
          masked = {
            rule: kind === 'swallows' ? 'or-true' : 'or-echo',
            severity: kind === 'swallows' ? 'error' : 'warn',
            by: ctx.src.slice(fallback.start, fallback.end),
            before: chain.pipelines[k], fallback, ctx,
          };
        }
      }
      this.pipeline(pipeline, { ...ctx, masked });
    });
  }

  pipeline(pipeline, ctx) {
    if (pipeline.negated) return;
    const { commands } = pipeline;
    if (commands.length > 1) this.pipelines.push(pipeline);
    commands.forEach((command, i) => {
      const last = i === commands.length - 1;
      const masked = last || ctx.state.pipefail || ctx.pipestatus ? ctx.masked : {
        rule: 'pipe', severity: 'error', by: commandName(commands.at(-1)) ?? 'the last command', pipeline, index: i, ctx,
      };
      // Every part of a multi-command pipeline runs in its own subshell.
      const own = commands.length > 1 ? { state: { ...ctx.state }, shell: masked } : {};
      this.command(command, { ...ctx, masked, ...own });
    });
  }

  command(command, ctx) {
    const child = { ...ctx, pipestatus: false };
    if (command.type === 'subshell') return this.list(command.body, { ...child, shell: ctx.masked, state: { ...ctx.state } });
    if (command.type === 'brace') return this.list(command.body, child);
    if (command.type === 'if') {
      // The condition consumes the exit code deliberately; only branches count.
      for (const branch of command.branches) this.list(branch, child);
      return;
    }
    if (command.type === 'loop') {
      this.list(command.body, { ...child, masked: ctx.masked ?? { rule: 'loop', severity: 'warn', by: 'the last iteration' } });
      return;
    }
    if (command.type === 'simple') this.simple(command, ctx, child);
  }

  simple(command, ctx, child) {
    const { state } = ctx;
    if (!command.words.length) {
      for (const word of command.assignments) {
        const [, name, value] = /^([A-Za-z_]\w*)\+?=([\s\S]*)$/.exec(word.value) ?? [];
        if (name && !word.subs.length) state.vars = { ...state.vars, [name]: value };
      }
      const sub = command.assignments.at(-1)?.subs.at(-1);
      if (sub) this.nested(ctx.src.slice(sub.start, sub.end), { ...child, base: ctx.base + sub.start, state: { ...state } });
      return;
    }

    let argv = command.words.map((w) => w.value);
    const variable = /^\$\{?(\w+)\}?$/.exec(command.words[0].raw);
    if (variable && Object.hasOwn(state.vars, variable[1])) {
      argv = [...state.vars[variable[1]].split(/\s+/).filter(Boolean), ...argv.slice(1)];
    }

    if (argv[0] === 'set') return applySet(state, argv.slice(1));
    if (/^(?:.*\/)?(?:ba|z)?sh$/.test(argv[0])) {
      const flag = argv.findIndex((a, i) => i > 0 && /^-[a-z]*c$/.test(a));
      if (flag !== -1 && argv[flag + 1] !== undefined) {
        const flags = argv.slice(1, flag + 1).join(' ');
        const fresh = { pipefail: /pipefail/.test(flags), errexit: /(^|\s)-[a-z]*e/.test(flags), errexitWorks: true, vars: {} };
        this.nested(argv[flag + 1], { ...child, state: fresh, fixable: false });
        return;
      }
    }

    // `(exit $tx_code)` is how our own fixes hand a check's result on.
    const carried = argv[0] === 'exit' && /^\$tx_(?:rc|code)$/.test(argv[1]);
    const label = carried ? 'the check' : checkLabel(argv, this.extra);
    if (!label) return;
    this.checks.push(label);
    if (ctx.masked) {
      this.findings.push({
        ...ctx.masked, check: label, fixable: ctx.fixable,
        start: ctx.base + command.start, end: ctx.base + command.end,
      });
    }
  }

  nested(src, ctx) {
    this.list(parse(src), { ...ctx, src, shell: ctx.masked });
  }
}

function applySet(state, args) {
  for (let i = 0; i < args.length; i++) {
    const match = /^([-+])([a-zA-Z]+)$/.exec(args[i]);
    if (!match) return;
    const on = match[1] === '-';
    if (match[2].includes('e')) state.errexit = on;
    if (match[2].endsWith('o')) {
      const name = args[++i];
      if (name === 'pipefail') state.pipefail = on;
      if (name === 'errexit') state.errexit = on;
    }
  }
}

const onlySimple = (chain) =>
  chain.pipelines.length === 1 && chain.pipelines[0].commands.length === 1 && chain.pipelines[0].commands[0].type === 'simple'
    ? chain.pipelines[0].commands[0] : null;
const isBareExit = (chain) => {
  const command = onlySimple(chain);
  return command?.words.length === 1 && ['exit', 'return'].includes(command.words[0].value);
};
const isExit = (chain) => chain.pipelines.some((p) => ['exit', 'return', 'exec'].includes(commandName(p.commands[0])));
const readsStatus = (src, node) => /\$\?|\$\{\?\}|PIPESTATUS|pipestatus/.test(src.slice(node.start, node.end));
const commandName = (command) => (command.type === 'simple' ? command.words[0]?.value.split('/').pop() ?? null : null);
const firstWord = (chain) => commandName(chain.pipelines[0].commands[0]);

function redirectsStdout(chain) {
  return chain.pipelines.some((p) => p.commands.some((c) =>
    c.redirects?.some((r) => /^(?:&>>?|>>?|>\|)$/.test(r.op) && ['', '1'].includes(r.fd))));
}

// What happens to a failure that reaches `|| fallback`?
function fallbackKind(pipeline, src, pipefail) {
  if (readsStatus(src, pipeline)) return 'handled';
  const [first, ...piped] = pipeline.commands;
  if (piped.length) {
    // The fallback's status is its last command's, which almost always succeeds.
    const kind = fallbackKind({ ...pipeline, commands: [first] }, src, pipefail);
    return pipefail && kind !== 'swallows' && kind !== 'prints' ? 'other' : 'prints';
  }
  const command = first;
  if (command.type === 'brace' || command.type === 'subshell') {
    const last = command.body.items.at(-1);
    const kind = last ? fallbackKind(last.pipelines.at(-1), src, pipefail) : 'other';
    // `(exit 1)` only leaves its own subshell: it fails like `false` does.
    return kind === 'exits' && command.type === 'subshell' ? 'other' : kind;
  }
  if (command.type !== 'simple') return 'other';
  if (!command.words.length) return 'handled'; // failed=1
  const [name, arg] = command.words.map((w) => w.value);
  if (name === 'exit' || name === 'return') return arg === '0' ? 'swallows' : 'exits';
  if (name === 'true' || name === ':') return 'swallows';
  if (name === 'echo' || name === 'printf') return 'prints';
  return 'other';
}

function describe({ rule, check, by, setE }) {
  switch (rule) {
    case 'pipe': return `The exit code is from \`${by}\`, not \`${check}\`. If \`${check}\` fails, this still reports success.`;
    case 'or-true': return `\`|| ${by}\` turns a failed \`${check}\` into exit code 0.`;
    case 'or-echo': return `If \`${check}\` fails, \`${by}\` runs and the exit code becomes 0.`;
    case 'loop': return `A loop only reports its last iteration, so an earlier \`${check}\` failure is lost. Add \`|| exit 1\` inside the loop.`;
    default: return `\`${by}\` runs after \`${check}\` and replaces its exit code.${setE ? ' `set -e` does not help: it usually has no effect in the Claude Code Bash tool.' : ''}`;
  }
}

// ---------------------------------------------------------------- repair

function repair(command, options, run) {
  let current = command;
  for (let round = 0; round < 8; round++) {
    const finding = run.findings.find((f) => f.rule !== 'sequence') ?? run.findings[0];
    if (!finding) return current;
    if (!finding.fixable) return null;
    const next = fixOne(current, finding, run, options);
    if (!next || next === current) return null;
    current = next;
    try { run = inspect(current, options); } catch { return null; }
  }
  return null;
}

function fixOne(src, finding, run, options) {
  const base = finding.ctx?.base ?? 0;
  const text = (node) => src.slice(base + node.start, base + node.end);

  if (finding.rule === 'or-true') {
    return splice(src, [[base + finding.before.end, base + finding.fallback.end, '']]);
  }
  if (finding.rule === 'or-echo') {
    return splice(src, [[base + finding.fallback.start, base + finding.fallback.end, `{ ${text(finding.fallback)}; false; }`]]);
  }
  if (finding.rule === 'pipe') {
    const { pipeline, index } = finding;
    const { commands } = pipeline;
    if (run.pipelines.every(drains)) return `set -o pipefail; ${src}`;
    if (text(pipeline).includes('<<')) return null;
    const consumer = commands[index + 1];
    if (consumer.redirects?.some((r) => r.op.startsWith('<'))) return null;
    const producerEnd = commands[index].end;
    const producer = src.slice(base + commands[0].start, base + producerEnd);
    const both = commands[index].pipesStderr ? ' 2>&1' : '';
    const rest = `${text(consumer)} < "$tx_log"${src.slice(base + consumer.end, base + pipeline.end)}`;
    return splice(src, [[base + commands[0].start, base + pipeline.end,
      `{ tx_log=$(mktemp); { ${producer}; } > "$tx_log"${both}; tx_code=$?; ${rest}; rm -f "$tx_log"; (exit $tx_code); }`]]);
  }
  if (finding.rule === 'sequence') {
    const { list, states, ctx } = finding;
    if (list.items.some((item) => isExit(item)) || list.items.at(-1).background) return null;
    const edits = [[base + list.items[0].start, base + list.items[0].start, 'tx_rc=0; ']];
    list.items.forEach((item, i) => {
      const last = i === list.items.length - 1;
      if (last || holdsCheck(item, { ...ctx, state: { ...states[i] } }, options)) {
        edits.push([base + item.end, base + item.end, ` || tx_rc=$?${last ? '; (exit $tx_rc)' : ''}`]);
      }
    });
    return splice(src, edits);
  }
  return null;
}

function holdsCheck(item, ctx, options) {
  const probe = new Inspector(options);
  const marker = { rule: 'probe' };
  probe.chain(item, { ...ctx, masked: marker, pipestatus: false });
  return probe.findings.some((f) => f.rule === 'probe');
}

function drains(pipeline) {
  return pipeline.commands.slice(1).every((command) => {
    const name = commandName(command);
    if (DRAINING.has(name)) return true;
    const args = command.words?.slice(1).map((w) => w.value) ?? [];
    if (name === 'sed') return !args.some((a) => /q/i.test(a));
    return name === 'awk' && !args.some((a) => /exit/.test(a));
  });
}

function splice(src, edits) {
  return edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])
    .reduce((out, [start, end, text]) => out.slice(0, start) + text + out.slice(end), src);
}
