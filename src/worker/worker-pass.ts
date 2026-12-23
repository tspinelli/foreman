import { relative } from 'node:path';
import { json, textFile } from '../core/files.ts';
import { ForemanError, type ForemanStore, type RunReceipt, type Task } from '../core/index.ts';
import { finishedTask, StartupFinished } from '../core/task-index.ts';
import { recoverCheckActivity } from './build-queue.ts';
import { getProposal, saveProposal, type Proposal } from '../core/proposals.ts';

const safetyInterval = 10_000;
const activeInterval = 1_000;

export class WorkerPass {
  #pending = true;
  #poll = false;
  #nextSafety = 0;
  #nextActive = 0;

  request() { this.#pending = true; }
  keepPolling() { this.#poll = true; }

  begin(active: boolean, activeEvery = activeInterval) {
    const now = Date.now();
    if (!this.#pending && !this.#poll && !active && now < this.#nextSafety) return false;
    // Active work alone (tasks running or waiting in a queue) needs a look about once a second for budgets
    // and stops, not four full scans a second; a change or an explicit poll still runs at once.
    if (!this.#pending && !this.#poll && active && now < this.#nextActive) return false;
    this.#nextActive = now + activeEvery;
    // Consume the wakeup before the scan so changes during it stay pending.
    this.#pending = this.#poll = false;
    this.#nextSafety = now + safetyInterval;
    return true;
  }
}

export class WorkerRestart {
  finished = new StartupFinished();
  #interrupted = new Map<string, string>();
  #sweepPending = false;
  #startupCleanup = new Set<string>();
  freed: Record<string, number> = {};

  async start(store: ForemanStore, recovering: Set<string>) {
    const inventory = await store.schedulerStartup();
    this.finished = inventory.finished;
    this.#sweepPending = this.finished.size > 0;
    this.#startupCleanup.clear();
    this.freed = {};
    recovering.clear();
    for (const id of inventory.ids) if (!this.finished.has(id)) recovering.add(id);
    for (const id of inventory.checking) await recoverCheckActivity(store, await store.getTask(id));
    return inventory.providerTasks;
  }

  loaded(group: string[], tasks: Task[], recovering: Set<string>) {
    for (const task of tasks) if (this.finished.delete(task.id)) {
      recovering.add(task.id);
      if (finishedTask(task)) this.#startupCleanup.add(task.id);
    }
    // Any selected IDs missing from the refreshed inventory were removed.
    for (const id of group) this.finished.delete(id);
  }

  interrupted(task: Task, runs: RunReceipt[]) {
    const { id, worker } = task;
    if (!worker || task.merge_review || task.landing?.review_head || task.resolve_files || task.snapshot_update?.inspect || task.snapshot_update?.state === 'started') return false;
    // A usage conflict can defer recovery after the receipt has already been marked ended.
    if (worker.process || worker.verify_processes?.length || runs.some(run => !run.ended && run.budget_epoch === worker.epoch)) {
      this.#interrupted.set(id, worker.epoch);
    }
    return this.#interrupted.get(id) === worker.epoch;
  }

  resolved(id: string) { this.#interrupted.delete(id); }

  cleaned(id: string) {
    if (!this.#startupCleanup.has(id)) this.#sweepPending = true;
  }

  cleanup(finished: ReadonlySet<string>) {
    for (const id of this.#startupCleanup) if (!finished.has(id)) this.#startupCleanup.delete(id);
    if (this.finished.size || !this.#sweepPending) return;
    this.#sweepPending = false;
    const freed = this.freed;
    this.freed = {};
    return freed;
  }
}

export async function pendingTaskChats(store: ForemanStore, tasks: Task[], pending: Set<string>, active: ReadonlyMap<string, { chatId?: string }>) {
  const tasksWithChat: Task[] = [];
  for (const task of tasks) {
    if (pending.has(task.id) && await store.pendingChat('task', task.id, active.get(task.id)?.chatId)) tasksWithChat.push(task);
  }
  return tasksWithChat;
}

export function finishWorkFor(task: Task, finished: Set<string>, state: { waiting: boolean; active: boolean; codexCleaned: boolean; cleaned: boolean; proposalPending: boolean }) {
  if (!finishedTask(task) || !state.waiting && !state.active && state.codexCleaned &&
      (state.cleaned || Boolean(task.unlanded) && task.state === 'done') && !state.proposalPending) finished.delete(task.id);
}

export class FinishedProposals {
  #settled = new Map<string, string>();
  #assignment = 0;

  #wake?: (id: string) => void;
  constructor(wake?: (id: string) => void) { this.#wake = wake; }

  async externalChange(store: ForemanStore, path: string) {
    const parts = relative(store.root, path).split('/');
    if (parts.length !== 4 || parts[0] !== 'projects' || parts[2] !== 'proposals' || !/^[a-f0-9-]+\.json$/.test(parts[3])) return;
    const proposal = json<Proposal | null>(await textFile(await store.path(...parts), 'null'), 'proposal');
    if (proposal) this.changed(proposal);
  }

  // Approval writes the proposal assignment after creating its task.
  changed = (proposal: Proposal) => {
    if (proposal.status !== 'applying' || typeof proposal.task !== 'string' || !proposal.task) return;
    this.#assignment++;
    this.reset(proposal.task);
    this.#wake?.(proposal.task);
  };

  reset(id: string) { this.#settled.delete(id); }

  pending(task: Task) {
    return Boolean(task.proposal_id && finishedTask(task) && this.#settled.get(task.id) !== this.#key(task));
  }

  #key(task: Task) { return [task.state, ...(task.proposal_ids ?? [task.proposal_id])].join(':'); }

  async settle(store: ForemanStore, task: Task) {
    if (!task.proposal_id || !this.pending(task)) return;
    const ids = task.proposal_ids ?? [task.proposal_id];
    const key = this.#key(task);
    const assignment = this.#assignment;
    for (const id of ids) {
      const proposal = await getProposal(store, id).catch(error => {
        if (task.state === 'cancelled' && error instanceof ForemanError && error.status === 404) return undefined;
        throw error;
      });
      if (proposal?.status !== 'applying') continue;
      if (task.state === 'done') await saveProposal(store, { ...proposal, status: 'approved' });
      else if (proposal.task === task.id) await saveProposal(store, { ...proposal, status: 'open', task: undefined });
    }
    if (this.#assignment === assignment) this.#settled.set(task.id, key);
  }
}
