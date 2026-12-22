import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/analyze.js';

const rules = (command, options) => {
  const { status, findings } = analyze(command, options);
  return status === 'masked' ? findings.map((f) => f.rule).join(',') : status;
};

const cases = [
  // [command, expected]
  ['npm test', 'ok'],
  ['npm test | tail -5', 'pipe'],
  ['npm test |& tail -5', 'pipe'],
  ['npm test 2>&1 |\n  tail -5', 'pipe'],
  ['CI=1 timeout 60 npx vitest run 2>&1 | grep FAIL', 'pipe'],
  ['cd app && npm test | tail && git commit -m x', 'pipe'],
  ['(cd app && npm test) | tail', 'pipe'],
  ['{ npm test; } 2>&1 | tail', 'pipe'],
  ['set -o pipefail; npm test | tail', 'ok'],
  ['set -euo pipefail\nnpm test | tail', 'ok'],
  ['set -o pipefail && npm test | tail', 'ok'],
  ['(set -o pipefail); npm test | tail', 'pipe'],
  ['set -o pipefail; set +o pipefail; npm test | tail', 'pipe'],
  ['npm test | tail; exit ${PIPESTATUS[0]}', 'ok'],
  ['npm test | tail; echo $?', 'pipe'],
  ['npm test || true', 'or-true'],
  ['npm test || :', 'or-true'],
  ['npm test || exit 0', 'or-true'],
  ['npm test || exit 1', 'ok'],
  ['npm test || { echo failed; exit 1; }', 'ok'],
  ['npm test || { echo failed; }', 'or-echo'],
  ['npm test && echo ok || echo failed', 'or-echo'],
  ['npm test || echo failed | tee log', 'or-echo'],
  ['npm test || true | cat', 'or-echo'],
  ['npm test || false || true', 'or-true'],
  ['npm run build || npm run build:old || true', 'or-true,or-true'],
  ['npm test || (exit 1)', 'ok'],
  ['(npm test || (exit 1)) || true', 'or-true'],
  ['npm test || failed=1; exit $failed', 'ok'],
  ['npm run build || npm run build:legacy', 'ok'],
  ['npm test; echo done', 'sequence'],
  ['npm test\necho done', 'sequence'],
  ['npm test; echo "exit: $?"', 'ok'],
  ['npm test; code=$?; echo done; exit $code', 'ok'],
  ['npm test; exit', 'ok'],
  ['npm test && echo done', 'ok'],
  ['# run tests\nnpm test # all of them', 'ok'],
  ['if npm test; then echo ok; else echo bad; fi', 'ok'],
  ['if [ -f x ]; then npm test | tail; fi', 'pipe'],
  ['if [[ -n $A && -z $B ]]; then npm test || true; fi', 'or-true'],
  ['for d in a b; do npm test; done', 'loop'],
  ['for d in a b; do npm test || exit 1; done', 'ok'],
  ['for d in a b; do (npm test || exit 1); done', 'loop'],
  ['{ npm test || exit 1; }; echo done', 'ok'],
  ['(npm test || exit 1); echo done', 'sequence'],
  ['(npm test || exit 1) | tail', 'pipe'],
  ['while read -r d; do npm test | tail; done < dirs', 'pipe'],
  ['bash -c "npm test | tail"', 'pipe'],
  ["bash -lc 'cd x && npm test' | tail", 'pipe'],
  ["bash -eo pipefail -c 'npm test | tail'", 'ok'],
  ['T="npm test"; $T | tail', 'pipe'],
  ['T="npm test"\n${T} --silent | tail', 'pipe'],
  ['out=$(npm test 2>&1)', 'ok'],
  ['out=$(npm test | tail)', 'pipe'],
  ['npm test & wait', 'ok'],
  ['(((cd a && npm test); ls); ls)', 'sequence'],
  ['((x = 1 + 2)); npm test', 'ok'],
  ['! npm test | tail', 'ok'],
  // Text that only mentions a check
  ['echo "npm test | tail"', 'ok'],
  ["grep -rn 'npm test' . | head", 'ok'],
  ['git commit -m "fix: npm test || true" | cat', 'ok'],
  ["cat > run.sh <<'EOS'\nnpm test | tail\nEOS", 'ok'],
  ["cat <<-EOS | tail\n\tnpm test\n\tEOS", 'ok'],
  // Escape hatch and unsupported syntax
  ['npm test | tail # truexit: ignore', 'ignored'],
  ['case $x in a) npm test | tail;; esac', 'unparsed'],
  ['npm test | tail "unterminated', 'unparsed'],
  ['f() { npm test | tail; }; f', 'unparsed'],
];

for (const [command, expected] of cases) {
  test(`${JSON.stringify(command)} -> ${expected}`, () => assert.equal(rules(command), expected));
}

test('set -e only counts where it works', () => {
  assert.equal(rules('set -e\nnpm test\necho done'), 'sequence');
  assert.equal(rules('set -e\nnpm test\necho done', { errexit: true }), 'ok');
  assert.equal(rules("bash -ec 'npm test; echo done'"), 'ok');
  assert.match(analyze('set -e; npm test; echo done').findings[0].message, /usually has no effect/);
});

test('recognises checks across ecosystems', () => {
  const checks = ['npm t', 'npm run test:unit', 'npm --prefix web run build', 'pnpm -F api test', 'pnpm lint', 'yarn tsc', 'yarn test',
    'bun test', 'npx -y jest', 'npm exec -- eslint .', './node_modules/.bin/tsc', 'node --test', 'node test/run-tests.js',
    'python3 -m pytest', 'python -m unittest', 'uv run pytest -q', 'poetry run mypy .', 'ruff check .', './scripts/run_tests.sh', 'bash ci/lint.sh',
    'cargo +nightly test', 'cargo clippy', 'go test ./...', 'dotnet test', 'dotnet build -c Release', './gradlew test', 'mvn -q verify',
    'make', 'cmake --build build', 'ctest', 'bundle exec rspec', 'docker compose build', 'sudo make test', 'env A=1 make', 'prettier --check .',
    '"C:/Program Files/dotnet/dotnet.exe" test'];
  for (const c of checks) assert.equal(rules(`${c} | tail`), 'pipe', c);
});

test('leaves everything else alone', () => {
  const others = ['npm install', 'npm run dev', 'npm ls', 'yarn add jest', 'node server.js', 'python app.py', 'git log', 'docker ps', 'cargo run',
    'go run .', 'dotnet run', 'jest --version', 'make --help', 'cat test.txt', 'ls tests/', 'prettier --write .', 'cat ./tests/data.json', 'pnpm add vitest', 'curl https://x/test'];
  for (const c of others) assert.equal(rules(`${c} | tail`), 'ok', c);
});

test('--extra adds project-specific checks', () => {
  assert.equal(rules('mycli validate-all | tail'), 'ok');
  assert.equal(rules('mycli validate-all x | tail', { extra: ['mycli validate-all'] }), 'pipe');
});
