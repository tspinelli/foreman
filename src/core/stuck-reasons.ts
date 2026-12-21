import { hiccups, stopHiccup } from './task-stop.ts';
import type { TaskEvent } from './types.ts';

export const pageLayoutStop = 'Page layout fails:';
export const testsBudgetStop = 'The Tests gate ran out of its time budget.';
export const testsBudgetMinutes = 45;
export const secretsStop = 'Secrets found before landing:';
export const checkSetupStop = 'This check cannot pass on the base either:';

export const packageFactStop = 'Published package information is missing.';

const reasons: [RegExp, string, string][] = [
  [/^(?:Couldn't update the task copy with |The task copy must include its dependencies )/, 'dependency-base', 'Task copy needs its dependencies'],
  [/A withheld shared file is tracked in the task copy:/i, 'withheld-tracked', 'Task copy tracks a file agents may not read'],
  [/^An earlier commit on this feature branch contains /i, 'withheld-history', 'Feature history contains a file agents may not read'],
  [/The local base branch .* now points at this task's own work/, 'base-self', "Base branch was moved onto the task's own work"],
  [/changed since this proposal|Existing CLAUDE\.md does not reference AGENTS\.md|approved (companion manifest|skill manifest|proposal files)|companion target is not a regular file/i, 'proposals', 'Context proposals failing to apply'],
  [/^(Couldn't get the project ready:|Foreman's check failed at|Build blocked at)/i, 'prepare', 'Build blocked or could not prepare'],
  [/^Published package information is missing\./, 'package-fact', 'Published package information is missing'],
  [/^Page layout fails:/, 'layout', 'New page layout problems'],
  [/^Screenshot update stopped/i, 'snapshots', 'Screenshot update could not finish'],
  [/^Fix again plan has no root cause/i, 'root-cause', 'Fix again plan missing root cause'],
  [/^The agent finished without changing anything/i, 'no-change', 'Agent changed nothing'],
  [/^The push was rejected:/i, 'push', 'Push rejected'],
  [/^Secrets found before landing:/, 'secrets', 'Secrets found before landing'],
  [/^The secrets scan couldn't run|^The task copy has staged changes outside the secrets scan/, 'secrets-scan', 'Secrets scan could not finish'],
  [/^Couldn't merge:.*is marked sensitive\b/i, 'merge-sensitive', 'Merge touched a sensitive file and needs your review'],
  [/^(Couldn't merge: (the latest .* changed the same lines|it conflicts with newer work)|Could not prepare the copy during the merge:)/i, 'merge', 'Could not merge (merge conflicts)'],
  [/^Couldn't merge:/i, 'landing-git', 'Landing stopped on a Git or remote error'],
  [/the fix attempt changed nothing/i, 'fix-no-change', 'A fix attempt changed nothing'],
  [/^This task's branch also contains work from /i, 'absorbed-work', 'Task branch contains other work'],
  [/^Foreman can't tell where this task's work starts/i, 'fork-point', 'Cannot find the start of the task branch'],
  [/still fails after the arbiter's scoped round and your extra round/i, 'arbiter-final', 'Review still failing after the extra round'],
  [/still fails after (?:one fix attempt|two fix attempts)\b/i, 'fix-rounds', 'Checks or review still failing after one or more fix rounds'],
  [/^The low-risk review found a blocking issue:/i, 'low-risk-review', 'Lightweight review found a blocking issue'],
  [/^This turned out to touch higher-risk work/, 'plan-risk-increased', 'The actual change exceeds the plan risk'],
  [/^High-risk review needs Codex\./i, 'high-risk-provider', 'High-risk review needs Codex'],
  [/^High-risk security review needs the other provider/i, 'high-risk-provider', 'Security review needs the other provider'],
  [/This check cannot pass on the base either:/i, 'check-setup', 'Check needs project setup'],
  [/^The checks failed after merging newer work:/i, 'after-merge', 'Checks failing after merging newer work'],
  [/^The Tests gate ran out of its time budget/i, 'tests-budget', 'Tests ran out of time'],
  [/^Ran out of its (time|token) budget/i, 'budget', 'Ran out of budget'],
  [/^This task has grown too large for one agent/, 'too-large', 'Task grew too large for one agent'],
  [/(?:was|were) cancelled, so this task will not start/i, 'waiting', 'A task it waited for was cancelled'],
  [/^Wrong project: this work belongs in /i, 'mismatch', 'Work belongs in another project'],
];

export const reasonKeys = [...new Set([...reasons.map(([, key]) => key), ...hiccups.flatMap(row => row.runs === 'stop' ? [row.reasonKey ?? row.kind] : []), 'other'])];

export function normalise(text: string) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

// Ignore transient paths and commit IDs in diagnostics, keeping the failure itself.
export function normaliseReason(text: string) {
  return normalise(text.replace(/(?:\/[^\s]+|\b[0-9a-f]{7,}\b)/gi, ''));
}

export function stuckReason(text: string) {
  const row = stopHiccup(text);
  if (row) return { key: row.reasonKey ?? row.kind, label: row.label };
  for (const [pattern, key, label] of reasons) if (pattern.test(text)) return { key, label };
  const clause = text.replace(/"[^"]*"|`[^`]*`|(?<!\w)'[^']*'|(?:\.?\.?\/|[\w.-]+\/)[^\s]+|\b[0-9a-f]{7,}\b|\d+/gi, '')
    .split(/[:.\n]/, 1)[0].replace(/\s+/g, ' ').trim();
  return { key: 'other:' + normalise(clause), label: clause || 'Other reason' };
}

export function circling(events: TaskEvent[]) {
  const last = events.filter(e => e.type === 'stuck').slice(-2);
  return last.length === 2 && stuckReason(last[0].text).key === stuckReason(last[1].text).key;
}
