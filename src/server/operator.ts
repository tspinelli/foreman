import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import type { ForemanStore, Task } from '../core/index.ts';
import { stuckReason } from '../core/stuck-reasons.ts';
import { transitionStamp } from '../core/transitions.ts';
import { git } from '../worker/git.ts';
import { repairNames } from '../worker/build-errors.ts';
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
    const record = (type: string, text: string, data = {}) => this.store.appendEvent(id, { t: new Date().toISOString(), type, text, data: { reason: key, ...data } });
    try {
      const fixed = await this.store.getProject(task.project).then(project => stuckRecheck(this.store, task, project, events)).catch(() => undefined);
      const since = events.slice(last + 1);
      if (fixed) {
        if (!since.some(e => e.type === 'operator-repair' && e.data.action === 'may-be-fixed')) {
          await record('operator-repair', `This may be fixed now: ${fixed.reason} Press “Try again”.`, { action: 'may-be-fixed', auto: false });
        }
        return;
      }
      if (events[last].text !== diagnosis || since.some(e => e.type.startsWith('operator-')) || this.skipped.get(id) === stamp) return;
      const adopting = ask?.default === 'adopt-generated';
      if (!adopting && events.some(e => e.type === 'operator-stopped' && e.data.reason === key)) return;
      // The guard already allowed one adoption for this copy, so only repairs since the copy last changed count.
      // The episode starts at the first stop recorded on this copy, as in the guard.
      let episode = adopting ? last : 0;
      for (let i = last - 1; adopting && i >= 0; i--) {
        const copy = events[i].data.ask?.copy;
        if (!copy) continue;
        if (['head', 'base', 'dirty'].some(field => copy[field] !== ask.copy[field])) break;
        episode = i;
      }
      const prior = events.slice(episode).find(e => e.type === 'operator-repair' && e.data.action !== 'may-be-fixed' && e.data.reason === key && (!adopting || e.data.auto && e.data.action === 'accept-lock'));
      if (prior) {
        await record('operator-stopped', `The same problem came back. On ${prior.t}: ${prior.text} Current diagnosis: ${diagnosis}`);
        return;
      }
      let action = '', button = '', check = false;
      if (task.merge_review && ['merge', 'merge-sensitive'].includes(key)) button = 'Approve this result and land';
      else if (key === 'prepare') {
        const details = await buildDetails(this.store, id);
        check = details.source === 'check';
        if (details.source === 'preparation' || check) {
          action = details.diagnoses?.[0]?.fixes[0] ?? 'build';
          if (diagnosis.startsWith("Foreman's check failed at Build:") && ['offline', 'locale', 'path', 'unknown', 'pod-pinned'].includes(details.diagnoses?.[0]?.id ?? '')) button = 'Run check again';
          else if (diagnosis.startsWith("Foreman's check failed at Build:") && action === 'accept-lock') button = repairNames[action];
          else if (action === 'accept-lock' && !/Podfile\.lock does not match its dependencies/.test(task.preparation?.error ?? '')) button = 'Try again with a note';
          else if (['accept-lock', 'clear', 'simulator'].includes(action) && !(action === 'accept-lock' && adopting)) button = repairNames[action];
          else if (!check && task.worker?.result && action !== 'accept-lock') button = 'Try again';
          else if (!check && action === 'build') action = 'retry preparation';
        }
      } else if (task.worker?.result && (diagnosis.startsWith("The check itself couldn't run:") || key === 'fix-rounds' && diagnosis.includes('Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.'))) action = 'retry checks';
      if (!action && !button) { this.skipped.set(id, stamp); return; }
      if (task.landing && !button) button = 'Try again';
      if (button) {
        await record('operator-repair', `Waiting for you because ${label}. Press “${button}”.`, { action: action || button, auto: false });
        return;
      }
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
          await record('operator-repair', `Foreman repaired this itself: ${repairNames[action] ?? action} because ${label}.`, { action, auto: true });
          recorded = true;
        }
      };
      if (['dependencies', 'pods', 'leftover', 'accept-lock'].includes(action)) await repairBuild(this.store, this.trying, id, { action }, before);
      if (check) await repairBuild(this.store, this.trying, id, { action: 'build' }, before);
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
