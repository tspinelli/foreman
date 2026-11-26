import type { Project, RunReceipt, Task, TaskEvent } from '../core/index.ts';
import { sensitivePath } from './config.ts';

// Overlap holds and expected waiting times, moved intact from src/worker/index.ts.
function sharedFiles(task: Task, other: Task, now: number) {
  if (task.state !== 'queued' || other.id === task.id || other.project !== task.project || other.feature !== task.feature ||
      !['running', 'checking', 'landing'].includes(other.state) || (other.worker?.pause?.until ?? 0) > now) return [];
  return task.files?.filter(file => other.files?.includes(file)) ?? [];
}

export function overlapShared(task: Task, tasks: Task[], now = Date.now()) {
  return tasks.filter(other => sharedFiles(task, other, now).length).map(other => other.id);
}

export function overlapHold(task: Task, tasks: Task[], project?: Project, now = Date.now()): Task['overlap'] {
  if (task.state !== 'queued' || !task.files?.length || task.overlap_ok || project?.overlap_hold === 'off') return;
  for (const other of tasks) {
    const files = sharedFiles(task, other, now);
    if (!files.length) continue;
    let why;
    if (other.state === 'landing') why = 'the other task is landing';
    else if (project?.overlap_hold === 'strict') why = 'this project waits for any shared file';
    else if (project && files.some(file => sensitivePath(project, file))) why = 'a shared file is sensitive';
    else if (task.size === 'large' && other.size === 'large') why = 'both tasks are large';
    else if (files.some(file => Array.isArray(task.areas?.[file]) && Array.isArray(other.areas?.[file]) &&
      task.areas[file].some(area => other.areas![file].some(name => name.trim().toLowerCase() === area.trim().toLowerCase())))) why = 'both plans change the same area';
    if (why) return { task: other.id, files, why };
  }
}

// Typical minutes measured Nov 22, used until a step has three local samples.
const typicalMinutes = { plan: 2, code: 2, check: 6, review: 3, landing: 3.5 };
export const typicalCheckMinutes = typicalMinutes.check;
type TimingHistory = { runs: Pick<RunReceipt, 'step' | 'started' | 'ended'>[]; events: TaskEvent[] };
export function expectedMinutes(blocker: Task, current: TimingHistory, history: TimingHistory[], now = Date.now()) {
  const typical = { ...typicalMinutes };
  const steps = Object.keys(typical) as (keyof typeof typical)[];
  for (const step of steps) {
    const samples: number[] = [];
    for (const { runs, events } of history) {
      if (step === 'landing' || step === 'check') {
        const state = step === 'check' ? 'checking' : 'landing';
        let entered;
        for (const e of events) {
          const reviewStarted = step === 'check' && e.type === 'gate-started' && ['review', 'security'].includes(String(e.data.gate));
          if ((e.data.from === state || reviewStarted) && entered !== undefined) {
            samples.push((Date.parse(e.t) - entered) / 60000);
            entered = undefined;
          }
          if (e.data.to === state) entered = Date.parse(e.t);
        }
      } else for (const r of runs) if (r.step === step && r.ended) samples.push((Date.parse(r.ended) - Date.parse(r.started)) / 60000);
    }
    samples.sort((a, b) => a - b);
    if (samples.length >= 3) typical[step] = (samples[Math.floor((samples.length - 1) / 2)] + samples[Math.floor(samples.length / 2)]) / 2;
  }
  const open = current.runs.findLast(r => !r.ended);
  const step = blocker.state === 'landing' ? 'landing' : blocker.state === 'checking' ? 'check' :
    open?.step === 'security' ? 'review' : steps.find(s => s === open?.step) ?? 'plan';
  const start = blocker.state === 'running' && open ? open.started : current.events.findLast(e => e.data.to === blocker.state)?.t;
  const elapsed = start ? Math.max(0, (now - Date.parse(start)) / 60000) : 0;
  return Math.ceil(steps.slice(steps.indexOf(step) + 1).reduce((sum, s) => sum + typical[s], Math.max(1, typical[step] - elapsed)));
}
