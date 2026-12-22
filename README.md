# truexit

**Your AI agent says the tests passed. The exit code it saw came from `tail`.**

[Русская версия](README.ru.md)

Coding agents shorten long output to save context:

```console
$ npm test 2>&1 | tail -20
$ echo $?
0          # npm test failed. This 0 belongs to tail.
```

The shell reports the *last* command in a pipe, so a failed test run looks like a success. Worse, `npm test | tail && git commit` commits the broken code. In [one team's measurement of 150 Claude Code sessions](https://github.com/anthropics/claude-code/issues/104504), 1,514 of 2,084 test runs (73%) were piped through `tail` or `head`.

truexit catches these commands before they run and hands the agent a corrected one. No dependencies, no network, no model calls.

## See how often it happens to you

```bash
npx github:cacawaca/truexit scan
```

This reads your Claude Code history locally and prints how many test, build and lint commands had an exit code that could lie, and how many really failed while reporting 0. Nothing leaves your machine.

## Install in Claude Code

```
/plugin marketplace add cacawaca/truexit
/plugin install truexit@truexit
```

Needs Node.js 20 or newer. From then on, a command that would hide a failure is not run, and Claude gets this instead:

```
truexit: not run, because its exit code would hide a failure.
- The exit code is from `tail`, not `npm test`. If `npm test` fails, this still reports success.
Run this instead:
set -o pipefail; npm test 2>&1 | tail -20
```

The hook never approves a command, so your permission rules keep working. If truexit itself hits a problem, it stays silent and the command runs as usual.

## What it catches

| Command | Problem | Default |
| :- | :- | :- |
| `npm test \| tail` | exit code comes from `tail` | block |
| `pytest \|\| true` | failure turned into 0 | block |
| `make > log 2>&1; tail log` | output hidden, exit code replaced | block |
| `npm run lint; npm test` | lint failure replaced by the next command | warn |
| `cargo test && echo OK \|\| echo FAIL` | always exits 0 | warn |
| `for d in a b; do npm test; done` | only the last run counts | warn |

It also looks inside `( )`, `{ }`, `if`, loops, `$( )`, `bash -c "..."` and variables (`T="npm test"; $T | tail`). It ignores text that only mentions a check, such as `grep "npm test" . | head`.

**`set -e` does not save you.** Claude Code's Bash tool runs commands in a way that [disables `set -e`](https://github.com/anthropics/claude-code/issues/90611). The old bash 3.2 that ships with macOS is an exception, so do not rely on either behaviour. `set -o pipefail` works everywhere, and that is what truexit suggests.

**`pipefail` is not always right either.** With `| head` it can fail a passing run (the producer is killed by SIGPIPE), and with `| grep` it fails when nothing matches. For those, truexit saves the output to a temporary file and returns the real exit code.

## Use it without Claude Code

```bash
npx github:cacawaca/truexit check "npm test | tail"
```

Exit code 0 means nothing is hidden, 1 means a failure would be hidden, 3 means the command could not be parsed. Add `--json` for scripts. From JavaScript:

```js
import { analyze } from 'truexit';
analyze('npm test | tail').fixed; // 'set -o pipefail; npm test | tail'
```

## Settings

| Setting | Effect |
| :- | :- |
| `# truexit: ignore` in a command | skip that command |
| `TRUEXIT_EXTRA="mycli verify,./go.sh"` | treat these prefixes as checks too |
| `TRUEXIT_MODE=note` | tell Claude about the problem, never block |

Recognised out of the box: npm, pnpm, yarn, bun, deno, jest, vitest, playwright, tsc, eslint, pytest, unittest, ruff, mypy, cargo, go, dotnet, maven, gradle, make, cmake, rspec, phpunit, swift, flutter, terraform, docker build and more, plus scripts with names like `run_tests.sh`.

## Limits

- It proves that an exit code is honest, not that the tests are good or that they were rerun after the last edit. For the second problem, see Stop hooks such as [Andon](https://github.com/PrimeFoldTools/Andon).
- `case`, shell functions and unusual syntax are not analysed. Those commands run unchanged.
- Only the Bash tool is covered, not PowerShell.
- `scan` counts a failure only when it recognises the test runner's summary, so the real number may be higher.

## How it is tested

Besides ordinary unit tests, a generator builds a couple of hundred random commands, runs them in a real bash with a failing check, and compares bash's exit code with truexit's verdict. Every suggested fix is run too: it must fail when the check fails, pass when it passes, and print the same output.

```bash
npm test
```

Found a command that truexit gets wrong? Open an issue with the command; it becomes a test case.

## License

MIT
