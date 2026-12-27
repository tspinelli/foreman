import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import type { ForemanStore, Task } from '../core/index.ts';
import { recordedStopAdvice } from '../core/stop-advice.ts';
import { stuckReason } from '../core/stuck-reasons.ts';
import { attemptStart, nextTry, operatorHiccup } from '../core/task-stop.ts';
import { transitionStamp } from '../core/transitions.ts';
import { git } from '../worker/git.ts';
import { repairNames } from '../worker/build-errors.ts';
import { refreshLaunchReason } from '../worker/launch-check.ts';
import type { TryManager } from '../worker/try.ts';
import { buildDetails, ProjectRepairBusy, repairBuild, stuckRecheck } from './builds.ts';

export class StuckOperator {
  timer?: NodeJS.Timeout;
  running = false;
  skipped = new Map<string, string>();

  readonly store: ForemanStore;
  readonly trying: TryManager;

  constructor(store: ForemanStore, trying: TryManager) {
    this.store = store;
    this.trying = trying;
  }

  start() {
    if (this.timer || process.env.FOREMAN_WORKER === 'off') return;
    void this.tick().catch(error => console.error('Stuck operator:', error.message));
    this.timer = setInterval(() => { void this.tick().catch(error => console.error('Stuck operator:', error.message)); }, 60000).unref();
  }

  stop() { clearInterval(this.timer); this.timer = undefined; }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const task of await this.store.listTasks()) {
        if (task.state === 'ready' && !task.trying?.running) await refreshLaunchReason(this.store, task);
        if (task.state === 'stuck' && task.worktree && !task.trying?.running) await this.handle(task);
        else this.skipped.delete(task.id);
      }
    } finally { this.running = false; }
  }

  private async handle(task: Task) {
    const { id, needs_you_reason: diagnosis } = task;
    const events = await this.store.readEvents(id);
    const last = events.findLastIndex(e => e.type === 'stuck');
    if (last < 0) return;
    const ask = events[last].data.ask;
    if (ask?.circling || ask?.quiet) return;
    const stamp = transitionStamp(events);
    const { key, label } = stuckReason(diagnosis);
    const row = operatorHiccup(diagnosis);
    const record = (type: string, text: string, data = {}) => this.store.appendEvent(id, { t: new Date().toISOString(), type, text, data: { reason: key, ...data } });
    try {
      const fixed = await this.store.getProject(task.project).then(project => stuckRecheck(this.store, task, project, events)).catch(() => undefined);
      const since = events.slice(last + 1);
      if (fixed) {
        const advice = recordedStopAdvice(task, fixed.reason);
        const recorded = since.some(e => e.type === 'operator-repair' && e.data.action === 'may-be-fixed');
        if (!recorded || task.stop_advice !== advice) {
          const updated = await this.store.updateTask(id, async current => {
            if (current.state === 'stuck' && current.needs_you_reason === diagnosis && transitionStamp(await this.store.readEvents(id)) === stamp)
              current.stop_advice = recordedStopAdvice(current, fixed.reason);
            return current;
          }, undefined, { preserveUpdated: true });
          if (!recorded && advice && updated.state === 'stuck' && updated.stop_advice === advice)
            await record('operator-repair', `This may be fixed now: ${fixed.reason}`, { action: 'may-be-fixed', auto: false, stop_advice: advice, stop: events[last].t });
        }
        return;
      }
      if (events[last].text !== diagnosis || since.some(e => e.type.startsWith('operator-')) || this.skipped.get(id) === stamp) return;
      const adopting = ask?.default === 'adopt-generated';
      // For adoption, the first stop on this copy also bounds the retry count.
      let episode = adopting ? last : 0;
      for (let i = last - 1; adopting && i >= 0; i--) {
        const copy = events[i].data.ask?.copy;
        if (!copy) continue;
        if ((['head', 'base', 'dirty'] as const).some(field => copy[field] !== ask.copy[field])) break;
        episode = i;
      }
      let action = '', button = '', details: Awaited<ReturnType<typeof buildDetails>> | undefined;
      if (task.merge_review?.checks?.passed && !task.merge_review.checks.failed?.length) button = 'Merge review';
      else if (task.merge_review && ['merge', 'merge-sensitive'].includes(key)) {
        action = 'Approve this result and land';
        button = task.check_merge ? 'Accept' : 'Accept and land';
      } else if (key === 'prepare') {
        details = await buildDetails(this.store, id);
        const check = details.source === 'check';
        if (details.source === 'preparation' || check) {
          action = details.diagnoses?.[0]?.fixes[0] ?? 'build';
          if (diagnosis.startsWith("Foreman's check failed at Build:") && ['offline', 'locale', 'path', 'unknown', 'pod-pinned'].includes(details.diagnoses?.[0]?.id ?? '')) button = 'Run check again';
          else if (diagnosis.startsWith("Foreman's check failed at Build:") && action === 'accept-lock') button = repairNames[action];
          else if (action === 'accept-lock' && !/Podfile\.lock does not match its dependencies/.test(task.preparation?.error ?? '')) button = 'Try again with a note';
          else if (['accept-lock', 'clear', 'simulator'].includes(action) && !(action === 'accept-lock' && adopting)) button = repairNames[action];
          else if (!check && task.worker?.result && action !== 'accept-lock') button = 'Try again';
        }
      }
      const attempt = !button && row?.when(task, details) ? nextTry(row, events, Math.max(attemptStart(events), episode)) : undefined;
      const step = attempt?.step;
      const fallback = (step ?? row?.steps[0])?.action;
      if (attempt && fallback && (!action || action === 'build')) action = fallback;
      if (!button && task.landing && (attempt || action)) button = 'Try again';
      if (button) {
        await record('operator-repair', `Waiting for you because ${label}. Press “${button}”.`, { action: action || button, auto: false });
        return;
      }
      if (!row || !attempt) { this.skipped.set(id, stamp); return; }
      if (!step) { await record('operator-stopped', row.gaveUp(diagnosis, attempt.n, attempt.earlier!)); return; }
      const project = await this.store.getProject(task.project);
      const copy = await realpath(task.worktree!);
      const location = relative(await realpath(project.repo), copy);
      if (location !== '..' && !location.startsWith('..' + sep)) throw new Error('The repair needs a task copy outside the project checkout.');
      const worktrees = await git(project.repo, ['worktree', 'list', '--porcelain'], AbortSignal.timeout(20000));
      if (!worktrees.split('\n\n').some(entry => entry.split('\n').includes(`worktree ${copy}`) && entry.split('\n').includes(`branch refs/heads/${task.branch}`))) throw new Error('The task copy no longer matches its branch.');
      let recorded = false;
      const before = async () => {
        const current = await this.store.getTask(id);
        if (current.state !== 'stuck' || current.worktree !== task.worktree || current.landing || current.trying?.running || current.needs_you_reason !== diagnosis || transitionStamp(await this.store.readEvents(id)) !== stamp) throw new Error('The task changed before the repair.');
        if (!recorded) {
          await record('operator-repair', step.text(repairNames[action] ?? action, label), { action, auto: true, hiccup: row.kind });
          recorded = true;
        }
      };
      if (row.remedy === 'repair' && step.wait === 'project idle' && ['dependencies', 'pods', 'leftover', 'accept-lock'].includes(action)) await repairBuild(this.store, this.trying, id, { action }, before);
      if (row.recheck) await repairBuild(this.store, this.trying, id, { action: 'build' }, before);
      else {
        await before();
        const result = await this.store.transition(id, 'retry', undefined, { state: 'stuck', event: stamp }, { auto: true });
        if (!result.ok) throw new Error(result.error.message);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
      if (error instanceof ProjectRepairBusy) return;
      await record('operator-stopped', `Foreman stopped the repair: ${message}`);
    }
  }
}
