import type { ForemanStore, Task } from '../core/index.ts';
import { dependencyState } from '../core/suggested-tasks.ts';
import { waitingForFeatureUpdate } from '../worker/feature-updates.ts';
import { isLandingLimitWait, onTheWay } from '../worker/landing-limit.ts';
import type { machineJobs } from '../worker/machine-jobs.ts';
import { cachedMachineReading } from '../worker/machine-readings.ts';

export const awaitingStart = (task: Readonly<Task>) => !task.needs_you && ['inbox', 'queued'].includes(task.state);
const name = (task: Readonly<Task>) => task.title + ' (' + task.id + ')';

export type StartBlocker = Pick<Task, 'id' | 'title' | 'state'> & { limit: boolean };

export function startWaits(store: ForemanStore, records: Readonly<Task>[], jobs: ReturnType<typeof machineJobs>,
  activity: (task: Readonly<Task>) => Promise<string | undefined>) {
  const byId = new Map(records.map(task => [task.id, task]));
  const named = (id: string) => byId.has(id) ? name(byId.get(id)!) : id;
  return async (task: Readonly<Task>, worker: string | undefined, pressure?: string,
    showLandingTasks?: (tasks: Pick<Task, 'id' | 'title'>[]) => void, showBlocker?: (other: StartBlocker) => void) => {
    const ownerHold = (other?: Readonly<Task>, limit = false) => {
      if (!showBlocker || !other || other.backlog || (task.state !== 'queued' && task.lane !== 'fast')) return false;
      const { id, title, state } = other;
      if ((state === 'ready' && other.kind === 'research') || !['ready', 'plan-ready', 'stuck', 'questions', 'decision'].includes(state)) return false;
      showBlocker({ id, title, state, limit });
      return true;
    };
    if (task.backlog) return 'In the backlog until you start it.';
    if (worker) return worker;
    if (task.worker?.environment) return task.worker.environment.message;
    const update = waitingForFeatureUpdate(task, records);
    if (task.after?.length && (!update || task.after.some(id => dependencyState(byId.get(id)) !== 'done'))) {
      task.after.some(id => ownerHold(byId.get(id)));
      const dependencies = task.after.map(id => {
        const other = byId.get(id);
        return named(id) + (other?.backlog ? ' leaves the backlog and' : '') +
          (other?.kind === 'research' ? ' has a ready report' : ' lands');
      });
      return 'Starts after ' + dependencies.join(' and ') + '.';
    }
    if (update) {
      ownerHold(update);
      return 'Waiting for ' + name(update) + ' to update the feature branch.';
    }
    const reason = jobs.find(job => job.waiting && job.task === task.id)?.reason;
    if (isLandingLimitWait(reason)) {
      const candidates = records.filter(other => other.project === task.project && onTheWay(other)).sort((a, b) => a.updated.localeCompare(b.updated));
      showLandingTasks?.(candidates.toSorted((a, b) => b.created.localeCompare(a.created)).map(({ id, title }) => ({ id, title })));
      const landing = candidates.find(other => other.state === 'landing' && jobs.some(job => job.task === other.id && !job.waiting))
        ?? candidates.find(other => other.state === 'landing');
      const ready = !showLandingTasks && candidates.find(other => other.state === 'ready');
      if (ready && showBlocker) {
        const limit = landing ? (await store.getProject(task.project)).gates?.landing_limit ?? 0 : undefined;
        if (limit === undefined || (limit > 0 && candidates.filter(other => other.state !== 'landing').length >= limit))
          ownerHold(ready, true);
      }
      if (landing) {
        const step = await activity(landing);
        return 'Waiting for ' + name(landing) + ' to land' + (step ? ': ' + step.replace(/[.!]$/, '') : '') + '.';
      }
      return ready ? reason!.replace('a task at Ready', () => name(ready) + ' at Ready') : reason;
    }
    if (pressure) return pressure;
    if (task.overlap) {
      ownerHold(byId.get(task.overlap.task));
      return 'Waiting for ' + named(task.overlap.task) + ': both change ' + task.overlap.files.join(', ') + '.';
    }
    if (/^Waiting for (a free core|free memory)|free heavy slot/i.test(reason ?? '')) {
      const running = jobs.filter(job => !job.waiting && job.task !== task.id);
      const job = running.find(job => ['test', 'typecheck', 'build'].includes(job.kind)) ?? running[0];
      if (job?.task && byId.get(job.task)?.trying?.running && ['build', 'try'].includes(job.kind))
        return 'Waiting for the test copy for ' + job.task + ' to stop.';
      if (job) {
        const what = ['test', 'typecheck'].includes(job.kind) ? 'a check' : 'a ' + job.kind + ' job';
        return 'Waiting for a free heavy slot: ' + what + (job.task ? ' for ' + named(job.task) : ' (' + job.label + ')') + ' is running.';
      }
      const load = cachedMachineReading(store)?.load1;
      return 'Waiting because the Mac is busy' + (load === undefined ? '' : ' (load ' + Math.round(load) + ')') + '.';
    }
    if (task.worker?.pause && task.worker.pause.until > Date.now() && task.worker.pause.reason) return task.worker.pause.reason;
    if (reason && reason !== 'Waiting for available resources.' && reason !== 'The job fits the available resources and is waiting to start.') {
      const reservation = reason.match(/^saving (?:cores|memory) for a (.+) \(([^)]+)\)$/);
      if (reservation) {
        const ahead = jobs.find(job => job.id === reservation[2]);
        const blocker = ahead?.task ? named(ahead.task) : ahead?.label ?? 'the ' + reservation[1];
        return 'Waiting for ' + blocker + ' to start first.';
      }
      const holder = jobs.find(job => reason.endsWith(' is in use by ' + job.id));
      if (holder) return 'Waiting for ' + (holder.task ? named(holder.task) : holder.label) + ' to finish using the shared resource.';
      if (reason.startsWith('Waiting for the test copy for ')) return reason;
      return reason.replace(/\b[\w-]+-\d{4,}\b/g, named);
    }
    return 'Starts within the next few seconds.';
  };
}
