// Decides whether a command is a "check": something whose exit code is the
// answer to "did it work?" - a test run, build, type check or lint.

const SCRIPT_NAME = /(?:^|[-_.:])(?:tests?|spec|lint|build|typecheck|type-check|check|verify|validate|compile|e2e|unit|integration|ci)(?:$|[-_.:])/i;
const HELP = new Set(['--help', '-h', '--version', '-V', 'help', 'version']);

const ALWAYS = new Set([
  'jest', 'vitest', 'mocha', 'ava', 'tap', 'karma', 'tsc', 'vue-tsc', 'tsup', 'eslint', 'oxlint', 'stylelint',
  'pytest', 'py.test', 'tox', 'nox', 'mypy', 'pyright', 'basedpyright', 'flake8', 'pylint', 'pyrefly',
  'make', 'gmake', 'nmake', 'ninja', 'ctest', 'msbuild', 'mvn', 'mvnw', 'gradle', 'gradlew', 'ant',
  'rspec', 'rubocop', 'phpunit', 'pest', 'phpstan', 'psalm', 'golangci-lint', 'staticcheck', 'shellcheck',
  'hadolint', 'actionlint', 'xcodebuild', 'detekt', 'ktlint', 'swiftlint', 'webpack', 'rollup', 'pre-commit',
]);

const SUBCOMMANDS = {
  cargo: ['test', 't', 'build', 'b', 'check', 'c', 'clippy', 'nextest', 'bench', 'miri'],
  go: ['test', 'build', 'vet'],
  dotnet: ['test', 'build', 'publish', 'pack', 'msbuild'],
  deno: ['test', 'check', 'lint'],
  bun: ['test', 'build'],
  node: ['--test'],
  playwright: ['test'],
  cypress: ['run'],
  ruff: ['check'],
  biome: ['check', 'ci', 'lint'],
  prettier: ['--check', '-c'],
  black: ['--check'],
  isort: ['--check', '--check-only'],
  next: ['build', 'lint'],
  vite: ['build'],
  nx: ['test', 'build', 'lint', 'run-many', 'affected'],
  turbo: ['test', 'build', 'lint', 'run'],
  bazel: ['test', 'build'],
  bazelisk: ['test', 'build'],
  swift: ['test', 'build'],
  zig: ['test', 'build'],
  mix: ['test', 'compile', 'credo', 'dialyzer'],
  rake: ['test', 'spec'],
  rails: ['test'],
  flutter: ['test', 'build', 'analyze'],
  dart: ['test', 'analyze', 'compile'],
  sbt: ['test', 'compile'],
  terraform: ['validate', 'plan'],
  tofu: ['validate', 'plan'],
  docker: ['build'],
  cmake: ['--build'],
  just: null, // null: judged by the recipe name
  task: null,
  composer: null,
};

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx']);
const INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'python', 'python3', 'py', 'node', 'ruby', 'tsx', 'ts-node', 'deno', 'bun', 'php']);
const VALUE_FLAGS = new Set(['--prefix', '-C', '--cwd', '--dir', '--filter', '-F', '--workspace', '-w', '-p', '--package', '--project', '--directory', '--with', '--manifest-path']);

const baseName = (word) => word.replace(/\\/g, '/').split('/').pop().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');

function dropFlags(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '--') return args.slice(i + 1);
    i += VALUE_FLAGS.has(args[i]) ? 2 : 1;
  }
  return args.slice(i);
}

/** Returns a short label such as "npm test", or null when the command is not a check. */
export function checkLabel(argv, extra = []) {
  const joined = argv.join(' ');
  for (const prefix of extra) {
    if (joined === prefix || joined.startsWith(`${prefix} `)) return prefix;
  }
  return classify(argv, 0);
}

function classify(argv, depth) {
  if (!argv.length || depth > 6) return null;
  const [head, ...args] = argv;
  const name = baseName(head);
  const again = (rest) => classify(rest, depth + 1);

  switch (name) {
    case 'time': case 'command': case 'exec': case 'nohup': case 'nice': case 'stdbuf': case 'xvfb-run': case 'winpty':
      return again(dropFlags(args));
    case 'sudo':
      return again(dropFlags(args));
    case 'env': case 'cross-env': {
      let rest = dropFlags(args);
      while (rest.length && /^\w+=/.test(rest[0])) rest = rest.slice(1);
      return again(rest);
    }
    case 'timeout': case 'gtimeout': {
      let i = 0;
      while (args[i]?.startsWith('-')) i += ['-s', '-k', '--signal', '--kill-after'].includes(args[i]) ? 2 : 1;
      return again(args.slice(i + 1));
    }
    case 'poetry': case 'pipenv': case 'hatch': case 'rye': case 'uv': case 'pdm': case 'pixi': {
      const rest = dropFlags(args);
      return rest[0] === 'run' ? again(dropFlags(rest.slice(1))) : null;
    }
    case 'bundle':
      return args[0] === 'exec' ? again(args.slice(1)) : null;
  }

  if (args.some((a) => HELP.has(a)) && args.length <= 2) return null;
  if (RUNNERS.has(name)) return again(dropFlags(args));
  if (PACKAGE_MANAGERS.has(name)) return packageManager(name, args, again);
  if (ALWAYS.has(name)) return name;

  if (name in SUBCOMMANDS) {
    const rest = dropFlags(args.filter((a) => !a.startsWith('+')));
    const wanted = SUBCOMMANDS[name];
    if (wanted === null) return rest[0] && SCRIPT_NAME.test(rest[0]) ? `${name} ${rest[0]}` : null;
    const flag = wanted.find((w) => w.startsWith('-') && args.includes(w));
    if (flag) return `${name} ${flag}`;
    if (wanted.includes(rest[0])) return `${name} ${rest[0]}`;
    if (name === 'docker' && ['compose', 'buildx'].includes(rest[0]) && rest[1] === 'build') return `docker ${rest[0]} build`;
  }

  if (/^(?:python[\d.]*|py)$/.test(name)) {
    const m = args.indexOf('-m');
    if (m !== -1) {
      if (['unittest', 'build', 'compileall', 'py_compile'].includes(args[m + 1])) return `python -m ${args[m + 1]}`;
      return again(args.slice(m + 1));
    }
  }
  if (INTERPRETERS.has(name) || /^python[\d.]*$/.test(name)) {
    const script = dropFlags(args)[0];
    return script && /\.\w+$/.test(script) && SCRIPT_NAME.test(baseName(script)) ? `${name} ${baseName(script)}` : null;
  }
  if (/[\\/]/.test(head) && SCRIPT_NAME.test(name)) return name;
  return null;
}

function packageManager(name, args, again) {
  const rest = dropFlags(args);
  const [verb, ...tail] = rest;
  if (!verb) return null;
  if (['exec', 'dlx', 'x'].includes(verb)) return again(dropFlags(tail));
  if (['run', 'run-script'].includes(verb)) {
    const script = dropFlags(tail)[0];
    return script && SCRIPT_NAME.test(script) ? `${name} run ${script}` : null;
  }
  if (['test', 't', 'tst'].includes(verb)) return `${name} test`;
  if (name === 'npm') return null;
  if (name === 'bun' && verb === 'build') return 'bun build';
  // pnpm, yarn and bun run scripts and binaries without "run".
  return again(rest) ?? (SCRIPT_NAME.test(verb) && !/\.\w+$/.test(verb) ? `${name} ${verb}` : null);
}
