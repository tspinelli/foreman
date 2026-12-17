import { git, forkPoint } from '../worker/git.ts';
import type { ForemanStore } from './store.ts';
import { stuckReason } from './stuck-reasons.ts';
import type { Task, TaskEvent } from './types.ts';

export function checkOnlyStop(task: Task, events: TaskEvent[]) {
  const stop = events.findLastIndex(event => event.type === 'stuck');
  if (stop < 0) return false;
  const reason = events[stop].text;
  const key = stuckReason(reason).key;
  const raisedReview = key === 'low-risk-review' && task.review_risk?.level === 'low' && task.review_risk_min;
  if (!raisedReview && task.gates?.some(gate => gate.status === 'failed')) return false;
  const before = events.slice(0, stop);
  const request = before.findLastIndex(event => ['decided', 'approved', 'owner-note'].includes(event.type) ||
    event.type === 'queued' && event.data.from === 'ready' || event.type === 'retried' && event.data.note);
  if (request > before.findLastIndex(event => event.type === 'check-started')) return false;
  const after = events.slice(stop + 1);
  if (after.some(event => ['queued', 'decided', 'owner-note'].includes(event.type) || event.type === 'retried' && event.data.note)) return false;
  return Boolean(raisedReview) || key === 'high-risk-provider' || reason.startsWith("Couldn't get the project ready:") || reason.startsWith("The check itself couldn't run:") ||
    ['push', 'landing-git', 'merge', 'merge-sensitive', 'waiting'].includes(key) || after.some(event => event.type === 'manual-resolution');
}

export async function canRetryChecks(store: ForemanStore, task: Task, events: TaskEvent[], signal: AbortSignal) {
  if (!task.worktree || !checkOnlyStop(task, events)) return false;
  // Imported commits alone do not mean the agent finished the request before setup failed.
  if (task.from_branch_copied && !(await store.readRuns(task.id)).some(run => run.step === 'code' && run.exit === 0)) return false;
  const chat = await store.readChat('task', task.id);
  if (chat.some(m => m.role === 'you' && ['sent', 'waiting'].includes(m.state))) return false;
  if (await git(task.worktree, ['status', '--porcelain'], signal)) return false;
  const { base } = await store.getProject(task.project);
  const fork = await forkPoint(task.worktree, 'HEAD', base, signal, task.feature);
  return Boolean(await git(task.worktree, ['diff', '--name-only', fork, 'HEAD', '--'], signal));
}
