import { randomUUID } from 'node:crypto';
import { wantAwake } from './keep-awake.ts';

type Action = 'wait' | 'start' | 'finish' | 'withdraw';
type Entry = {
  id: string; label: string; project: string | null; kind: string; task: string | null;
  reason: string; at: number; waiting: boolean; front?: boolean;
  replay: (reason: string) => void;
};
const jobs = new WeakMap<object, Map<string, Entry>>();

export const taskFromLabel = (label: string) => label.match(/\b([a-z0-9-]+-\d{4,})$/i)?.[1] ?? null;

export function schedulerWaitMessage(reason: string) {
  if (/^needs \S+ cores, \S+ free$/.test(reason)) return 'Waiting for a free core (the Mac is busy)';
  if (/^needs \S+ GB of memory, \S+ GB free$/.test(reason)) return 'Waiting for free memory (the Mac is busy)';
  return reason;
}

export function watchAdmission(store: object, label: string, project: string | null, kind: string, replay: Entry['replay']) {
  const id = randomUUID();
  const entries = jobs.get(store) ?? new Map<string, Entry>();
  jobs.set(store, entries);
  return Object.assign((action: Action, reason: string) => {
    let front = false;
    if (action === 'finish' || action === 'withdraw') entries.delete(id);
    else {
      const before = entries.get(id);
      front = action === 'wait' && before?.front === true;
      entries.set(id, { id, label, project, kind, task: project && taskFromLabel(label), reason,
        at: before?.waiting === (action === 'wait') ? before.at : Date.now(), waiting: action === 'wait', front, replay });
    }
    wantAwake('jobs', [...entries.values()].some(entry => !entry.waiting));
    return front;
  }, { id });
}

export function machineJobs(store: object) {
  return [...jobs.get(store)?.values() ?? []].map(({ replay, ...job }) => ({ ...job, reason: schedulerWaitMessage(job.reason) }));
}

export function moveMachineJob(store: object, id: string) {
  const entries = jobs.get(store);
  const target = entries?.get(id);
  if (!entries || !target?.waiting) return false;
  for (const entry of entries.values()) {
    if (entry === target || !entry.front) continue;
    entry.front = false;
    entry.replay(entry.reason);
  }
  target.front = true;
  target.replay(target.reason);
  return true;
}
