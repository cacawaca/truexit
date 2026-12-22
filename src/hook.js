import { analyze } from './analyze.js';

/**
 * Claude Code PreToolUse hook. Never approves anything: it either denies the
 * call with a corrected command, adds a note for Claude, or stays silent, so
 * the normal permission flow is untouched.
 *
 * @param {object} input  the hook's stdin JSON
 * @param {{ mode?: 'deny'|'note', strict?: boolean, extra?: string[] }} [options]
 * @returns {object|null} the hook's stdout JSON, or null for no output
 */
export function preToolUse(input, { mode = 'deny', strict = false, extra = [] } = {}) {
  const command = input?.tool_input?.command;
  if (input?.tool_name !== 'Bash' || typeof command !== 'string') return null;

  const { status, findings, fixed } = analyze(command, { extra });
  if (status !== 'masked') return null;

  const blocking = strict || findings.some((f) => f.severity === 'error');
  const problems = [...new Set(findings.map((f) => f.message))].map((m) => `- ${m}`).join('\n');

  if (mode === 'deny' && blocking) {
    return output({
      permissionDecision: 'deny',
      permissionDecisionReason: [
        'truexit: not run, because its exit code would hide a failure.',
        problems,
        fixed ? `Run this instead:\n${fixed}` : 'Run the check on its own, without a pipe or a fallback, and read its exit code.',
        'If hiding the failure is intended, append the comment `# truexit: ignore`.',
      ].join('\n'),
    });
  }
  return output({
    additionalContext: `truexit: do not take exit code 0 as proof that this passed.\n${problems}\nRead the output, or rerun the check on its own before reporting success.`,
  });
}

const output = (fields) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } });
