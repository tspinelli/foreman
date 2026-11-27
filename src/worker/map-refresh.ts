import type { ForemanStore } from '../core/store.ts';
import { mapOn, type Project, type Task } from '../core/types.ts';
import { git } from './git.ts';
import { observedMapBase } from '../core/map-context.ts';
import { mapBaseAlreadyChecked, mapState, refreshApprovedMap } from './project-map.ts';

type Update = Parameters<typeof refreshApprovedMap>[2];
type Job = { next?: Update; run: Promise<void> };
const workers = new WeakMap<ForemanStore, { next: number; jobs: Map<string, Job>; poll?: Promise<void>; controller: AbortController }>();

function jobsFor(store: ForemanStore) {
  const existing = workers.get(store);
  if (existing) return existing;
  const state = { next: 0, jobs: new Map<string, Job>(), controller: new AbortController() };
  workers.set(store, state);
  return state;
}

function enqueue(store: ForemanStore, project: Project, update: Update) {
  const worker = jobsFor(store);
  if (worker.controller.signal.aborted) return;
  const current = worker.jobs.get(project.id);
  if (current) { current.next = update; return current.run; }
  const job: Job = { next: update, run: Promise.resolve() };
  worker.jobs.set(project.id, job);
  job.run = Promise.resolve().then(async () => {
    while (job.next && !worker.controller.signal.aborted) {
      const next = job.next;
      job.next = undefined;
      await refreshApprovedMap(store, project, next, worker.controller.signal).catch(error =>
        store.changes.emit('warning', `Could not refresh the project map for ${project.name}: ${error.message}`));
    }
  }).finally(() => worker.jobs.delete(project.id));
  return job.run;
}

export function landedProjectMap(store: ForemanStore, project: Project, task: Task, commit: string, members = [task.id]) {
  if (mapOn(project)) return enqueue(store, project, { commit, reason: 'Landed ' + members.join(', '), task });
}

async function observe(store: ForemanStore, tasks: Task[]) {
  const worker = jobsFor(store);
  for (const project of await store.listProjects()) {
    if (!mapOn(project) || worker.jobs.has(project.id) || worker.controller.signal.aborted) continue;
    try {
      const state = await mapState(store, project);
      if (!state.approved || state.status === 'running') continue;
      const signal = AbortSignal.timeout(5000);
      const commit = await observedMapBase(project);
      if (worker.jobs.has(project.id) || mapBaseAlreadyChecked(state, commit)) continue;
      const landed = tasks.find(t => t.project === project.id && t.state === 'done' && t.landed_commit === commit &&
        (!t.feature || t.feature_work?.action === 'finish') && t.feature_work?.action !== 'sync');
      // A landing can be ahead of both visible refs when the owner's local base is left alone.
      if (!landed && state.observed === commit && state.commit !== commit &&
          await git(project.repo, ['merge-base', state.commit, commit], signal).catch(() => '') === commit) continue;
      if (!worker.jobs.has(project.id)) void enqueue(store, project, { commit, reason: landed ? 'Landed ' + landed.id : 'Base branch changed', task: landed, observed: commit });
    } catch (error) {
      store.changes.emit('warning', `Could not check the project map for ${project.name}: ${(error as Error).message}`);
    }
  }
}

export function pollProjectMaps(store: ForemanStore, tasks: Task[]) {
  const worker = jobsFor(store);
  if (worker.controller.signal.aborted || worker.poll || Date.now() < worker.next) return;
  worker.next = Date.now() + 10000;
  worker.poll = observe(store, tasks).catch(error => store.changes.emit('warning', error.message)).then(() => { worker.poll = undefined; });
}

export async function stopProjectMaps(store: ForemanStore) {
  const worker = workers.get(store);
  if (!worker) return;
  worker.controller.abort();
  await Promise.allSettled([worker.poll, ...[...worker.jobs.values()].map(job => job.run)]);
  workers.delete(store);
}
