import type { Task, TaskEvent, Usage, RunReceipt } from '../core/types.ts';

export const newTokens = (run: RunReceipt) => run.tokens.input - run.tokens.cached + run.tokens.output;
export function cacheByModel(runs: Usage[]) {
  const cache = new Map<string, { model: string; tokens: { input: number; cached: number; written: number } }>();
  for (const run of runs) {
    const model = run.model || '';
    const group = cache.get(model) ?? { model, tokens: { input: 0, cached: 0, written: 0 } };
    group.tokens.input += run.tokens.input || 0;
    group.tokens.cached += run.tokens.cached || 0;
    group.tokens.written += run.tokens.written || 0;
    cache.set(model, group);
  }
  return [...cache.values()];
}

export const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

export type TaskHistory = { task: Task; events: TaskEvent[] };
export type Period = { since: number; until: number; previousSince: number };

function waitingTime(ready: number, decision: number) {
  let total = 0;
  const day = new Date(ready);
  while (+day < decision) {
    const start = day.setHours(7, 0, 0, 0);
    const end = day.setHours(24, 0, 0, 0);
    total += Math.max(0, Math.min(end, decision) - Math.max(start, ready));
  }
  return total;
}

function samples() {
  return { finished: 0, first: 0, waits: [] as number[], waitingTasks: new Set<string>(),
    mature: 0, fixed: 0, landed: 0, tokens: 0 };
}

function figures(row: ReturnType<typeof samples>) {
  const average = (sum: number, tasks: number) => ({ value: tasks ? sum / tasks : null, tasks });
  return {
    accepted: average(row.first, row.finished),
    waiting: { value: median(row.waits), tasks: row.waitingTasks.size },
    fixed: average(row.fixed, row.mature),
    tokens_per_landed: average(row.tokens, row.landed),
  };
}

export function periodFigures(history: TaskHistory[], tokens: Map<string, number>, period: Period) {
  const current = samples(), previous = samples();
  const bucket = (at: number) => at >= period.since && at <= period.until ? current
    : at >= period.previousSince && at < period.since ? previous : undefined;
  const mentions = new Map<string, number[]>();
  for (const { task } of history) {
    if (/^Systemic fix:/i.test(task.title)) continue;
    const ids = (task.title + '\n' + task.request).toLowerCase().match(/(?<![a-z0-9_-])[a-z0-9]+-\d{4}(?![a-z0-9_-])/g);
    for (const id of new Set(ids)) {
      const key = task.project + '/' + id;
      const times = mentions.get(key) ?? [];
      times.push(Date.parse(task.created));
      mentions.set(key, times);
    }
  }

  for (const { task, events } of history) {
    const automatic = events.some(e => e.type === 'low-risk-landing');
    let ready: number | undefined, accepted = false, sentBack = false;
    for (const event of events) {
      const { action, from, to, auto } = event.data;
      const at = Date.parse(event.t);
      if (to === 'ready') ready = at;
      if (from === 'ready' && to !== 'ready') {
        const row = bucket(at);
        if (row && ready !== undefined && at >= ready && !auto && !(automatic && to === 'landing') &&
            ['landing', 'queued', 'running', 'done', 'cancelled'].includes(String(to))) {
          row.waits.push(waitingTime(ready, at));
          row.waitingTasks.add(task.id);
        }
        ready = undefined;
      }
      if (action === 'request-changes' || action === 'follow-up' || from === 'ready' && (to === 'queued' || to === 'running')) sentBack = true;
      if (!auto && !automatic && (action === 'accept' || action === 'accept-anyway' || from === 'ready' && to === 'landing')) accepted = true;
      if (to !== 'done') continue;
      const row = bucket(at);
      const landed = action === 'landed' && !task.kind;
      if (row && (landed && accepted || task.kind === 'research' && action === 'finish')) {
        row.finished++;
        if (!sentBack) row.first++;
      }
      if (!landed) continue;
      if (row) {
        row.landed++;
        row.tokens += tokens.get(task.id) ?? 0;
      }
      // Date each landing by the end of its full 14 local days of follow-up.
      const date = new Date(at);
      const deadline = date.setDate(date.getDate() + 14);
      const mature = bucket(deadline);
      if (mature) {
        mature.mature++;
        if (mentions.get(task.project + '/' + task.id)?.some(t => t > at && t <= deadline)) mature.fixed++;
      }
    }
  }
  return { current: figures(current), previous: figures(previous) };
}
