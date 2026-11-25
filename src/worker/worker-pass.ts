import { ForemanError, type ForemanStore, type Task } from '../core/index.ts';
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

export class FinishedProposals {
  #settled = new Map<string, string>();
  #assignment = 0;

  // Approval writes the proposal assignment after creating its task.
  changed = (proposal: Proposal) => {
    if (proposal.status !== 'applying' || !proposal.task) return;
    this.#assignment++;
    this.reset(proposal.task);
  };

  reset(id: string) { this.#settled.delete(id); }

  async settle(store: ForemanStore, task: Task) {
    if (!task.proposal_id || task.state !== 'done' && task.state !== 'cancelled') return;
    const ids = task.proposal_ids ?? [task.proposal_id];
    const key = [task.state, ...ids].join(':');
    if (this.#settled.get(task.id) === key) return;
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
