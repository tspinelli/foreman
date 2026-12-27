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
  [/^(?:The task copy changed after review|Foreman has no record of the reviewed commit)\./, 'changed-after-review', 'Task copy changed after review'],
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

export function requestedStuckReason(request: string) {
  const name = (request.match(/^Stuck reason:[ \t]*(.+)$/im) ??
    request.match(/^Cause\r?\n(.+?)\. Recorded example:/))?.[1].trim().toLowerCase();
  if (!name) return;
  if (name === 'load-related' || name === 'check recovered on retry after machine pressure') return 'load-related';
  if (reasonKeys.includes(name) || name.startsWith('other:')) return name;
  for (const row of hiccups) {
    if (row.runs === 'stop' && row.label.toLowerCase() === name) return row.reasonKey ?? row.kind;
  }
  return reasons.find(([, , label]) => label.toLowerCase() === name)?.[1] ?? 'other:' + normalise(name);
}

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

// Owner-facing symptom and the work a backlog task would propose.
const suggestions: Record<string, [string, string]> = {
  'dependency-base': ['Tasks cannot start without earlier changes', 'bring in missing changes before work starts'],
  'withheld-tracked': ['A private file blocks the task copy', 'flag tracked private files during setup'],
  'withheld-history': ['A private file in earlier work blocks the task', 'identify the offending change before work starts'],
  'base-self': ['Tasks stop when their own work appears on the base branch', 'detect branch mix-ups earlier'],
  proposals: ['Approved instructions no longer fit the files', 'refresh outdated proposals before approval'],
  prepare: ['Tasks stall during setup', 'find and repair the failing setup step'],
  'package-fact': ['Missing package details block work', 'check for missing details during setup'],
  layout: ['Tasks stop for you when a page has a layout problem', 'try a layout fix before asking you'],
  snapshots: ['Page screenshots fail to update', 'repair the failing screenshot step'],
  'root-cause': ['Repeat fixes stall without an explanation', 'require the cause in the first plan'],
  'no-change': ['You get a task back with no changes', 'clarify what the agent needs to change'],
  push: ['The server rejects finished work', 'find why the server refuses the update'],
  secrets: ['Private values block finished work', 'catch private values earlier'],
  'secrets-scan': ['Work stops when the privacy check cannot finish', 'repair the check before landing'],
  'merge-sensitive': ['Combining changes needs your review of sensitive files', 'prepare a resolution for you to review'],
  merge: ['Tasks stop when newer work changes the same lines', 'try to resolve conflicts before asking you'],
  'landing-git': ['Finished work stalls while updating the project', 'diagnose the failed project update'],
  'fix-no-change': ['A repair leaves the problem untouched', 'show the agent what still needs fixing'],
  'absorbed-work': ['Other changes get mixed into your task', 'keep unrelated work separate'],
  'fork-point': ['Foreman cannot tell which changes belong to your task', 'record where the task started'],
  'arbiter-final': ['Review still fails after your extra attempt', 'find what repeated repairs missed'],
  'fix-rounds': ['You still get failures after automatic repairs', 'identify what the repairs missed'],
  'low-risk-review': ['Review blocks a simple change', 'catch the recurring issue earlier'],
  'plan-risk-increased': ['A change needs more review than planned', 'spot higher risks during planning'],
  'high-risk-provider': ['Security review stalls without a second reviewer', 'check reviewer availability earlier'],
  'check-setup': ['Checks fail even without your changes', 'repair the project check setup'],
  'after-merge': ['Tasks stop when checks fail after newer work is added', 'find which changes broke the checks'],
  'tests-budget': ['Tests time out before you get a result', 'find which tests take too long'],
  budget: ['Tasks run out of their allowance', 'find which step uses too much'],
  'too-large': ['Work gets too large for one agent', 'split large tasks into smaller steps'],
  waiting: ['A cancelled task blocks later work', 'flag blocked work when you cancel'],
  mismatch: ['Work starts in the wrong project', 'check the project before starting'],
  restart: ['A restart interrupts your work', 'resume interrupted steps safely'],
  busy: ['Your Mac is too busy to retry work', 'wait for a quieter time to retry'],
  'base-moved': ['New changes interrupt a running task', 'refresh the task copy earlier'],
  'push-moved': ['Newer work interrupts the final update', 'refresh the project before sending changes'],
  'agent-capacity': ['Tasks stall when the model is busy', 'retry when capacity returns'],
  'agent-network': ['An agent loses its connection mid-task', 'resume work when the connection returns'],
  network: ['A lost connection interrupts work', 'retry interrupted updates safely'],
  'load-related': ['Checks need another try when your Mac is busy', 'schedule demanding checks at quieter times'],
};

export function stuckSuggestion(key: string, label: string, count: number) {
  const [title, action] = suggestions[key] ?? [label, 'trace the shared cause and propose a fix'];
  return { title, why: `This happened ${count} times in the last seven days. Adding this asks Foreman to ${action}.`, action: 'Add to backlog' };
}
