import { ForemanError, type RunReceipt, type Task, type TaskEvent, type Usage } from '../core/types.ts';
import { completedStageTimes } from './task-stages.ts';

export const newTokens = (run: RunReceipt) => run.tokens.input - run.tokens.cached + run.tokens.output;

type Group = { k: string; runs: number; i: number; c: number; o: number };

function contextUsage(usage: Usage[], taskIds: Set<string>) {
  const arm = () => ({ runs: 0, reads: 0, searches: 0, tokens: 0 });
  const counts = () => ({ recorded: 0, notes: 0, map: 0, used: arm(), unused: arm() });
  const groups = new Map<string, ReturnType<typeof counts>>();
  const runs = new Map(usage.filter(run => run.ended && taskIds.has(run.task))
    .map(run => [JSON.stringify([run.task, run.run, run.started]), run]));
  for (const run of runs.values()) {
    const group = groups.get(run.project) ?? counts();
    groups.set(run.project, group);
    const map = Boolean(run.map_notes_opened?.length || run.notes_opened?.some(note => note.startsWith('map/')));
    // An older run with only map evidence can confirm an opening but cannot confirm that neither list was used.
    if (!run.notes_opened && !map) continue;
    const notes = Boolean(run.notes_opened?.some(note => !note.startsWith('map/')));
    group.recorded++;
    group.notes += Number(notes);
    group.map += Number(map);
    if (!run.exploration) continue;
    const comparison = notes || map ? group.used : group.unused;
    comparison.runs++;
    comparison.reads += run.exploration.reads;
    comparison.searches += run.exploration.searches;
    comparison.tokens += newTokens(run);
  }
  return [...groups].map(([project, { used, unused, ...openings }]) => {
    const difference = (metric: 'reads' | 'searches' | 'tokens') => used[metric] / used.runs - unused[metric] / unused.runs;
    return { project, ...openings, used: used.runs, unused: unused.runs, difference: Math.min(used.runs, unused.runs) < 5 ? null : {
      reads: difference('reads'), searches: difference('searches'), tokens: difference('tokens'),
    } };
  });
}

export function summarizeUsage(usage: Usage[], timeZone: string | undefined, projectTasks: Task[]) {
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new ForemanError('Choose a valid time zone for usage.');
  }
  const days = new Map<string, Group>(), models = new Map<string, Group>();
  const tasks = new Map<string, Group & { project: string }>();
  const cache = new Map<string, { model: string; tokens: { input: number; cached: number; written: number } }>();
  const totals = { runs: 0, input: 0, cached: 0, output: 0 };

  function add<T extends Group>(groups: Map<string, T>, k: string, run: Usage, extra: Omit<T, keyof Group>) {
    const group = groups.get(k) ?? { ...extra, k, runs: 0, i: 0, c: 0, o: 0 } as T;
    group.runs++;
    group.i += run.tokens.input || 0;
    group.c += run.tokens.cached || 0;
    group.o += run.tokens.output || 0;
    groups.set(k, group);
  }
  for (const run of usage) {
    add(days, calendar.format(new Date(run.started)), run, {});
    add(models, `${run.agent} ${run.model || 'default'}`, run, {});
    add(tasks, run.task, run, { project: run.project });
    const model = run.model || '';
    const rollup = cache.get(model) ?? { model, tokens: { input: 0, cached: 0, written: 0 } };
    rollup.tokens.input += run.tokens.input || 0;
    rollup.tokens.cached += run.tokens.cached || 0;
    rollup.tokens.written += run.tokens.written || 0;
    cache.set(model, rollup);
    totals.runs++;
    totals.input += run.tokens.input || 0;
    totals.cached += run.tokens.cached || 0;
    totals.output += run.tokens.output || 0;
  }
  const byTokens = (a: Group, b: Group) => b.i + b.o - (a.i + a.o);
  return {
    days: [...days.values()].sort((a, b) => b.k.localeCompare(a.k)),
    models: [...models.values()].sort(byTokens),
    biggest: [...tasks.values()].sort(byTokens).slice(0, 15),
    cache: [...cache.values()],
    context_usage: contextUsage(usage, new Set(projectTasks.map(task => task.id))),
    totals,
  };
}

type TaskHistory = { task: Task; events: TaskEvent[] };

export async function usageHeadlines(
  history: TaskHistory[], usage: Usage[], previous: Usage[],
  period: { since: number; until: number; previousSince: number }, reworkTokens: number,
  readRuns: (id: string) => Promise<RunReceipt[]>,
) {
  const currentIds = new Set<string>(), previousIds = new Set<string>();
  for (const { task, events } of history) {
    if (task.kind === 'research') continue;
    const landings = events.filter(event => event.data.to === 'done' && event.data.action === 'landed');
    for (const event of landings) {
      const at = Date.parse(event.t);
      if (at >= period.since && at <= period.until) currentIds.add(task.id);
      if (at >= period.previousSince && at < period.since) previousIds.add(task.id);
    }
  }
  const averageTokens = (runs: Usage[], ids: Set<string>) => ids.size
    ? runs.reduce((sum, run) => sum + (ids.has(run.task) ? newTokens(run) : 0), 0) / ids.size : null;
  const current = averageTokens(usage, currentIds), prior = averageTokens(previous, previousIds);
  const measured = await Promise.all(history.filter(({ task }) => currentIds.has(task.id)).map(async ({ task, events }) => {
    // Use the history through the landing in this period, even if the task was later reopened.
    const last = events.findLastIndex(event => event.data.to === 'done' && event.data.action === 'landed' && Date.parse(event.t) <= period.until);
    const landed = events[last].t;
    const runs = (await readRuns(task.id)).filter(run => Date.parse(run.started) <= Date.parse(landed));
    return completedStageTimes({ ...task, state: 'done', updated: landed }, events.slice(0, last + 1), runs);
  }));
  const stages = measured[0]?.map(({ name }, index) => measured.reduce((sum, row) => ({
    name, working_ms: sum.working_ms + row[index].working_ms, waiting_ms: sum.waiting_ms + row[index].waiting_ms,
  }), { name, working_ms: 0, waiting_ms: 0 })) ?? [];
  const total = usage.reduce((sum, run) => sum + newTokens(run), 0);
  return {
    new_tokens: total,
    tokens_per_landed: current,
    previous_tokens_per_landed: prior,
    change: current !== null && prior !== null && prior > 0 ? (current - prior) / prior : null,
    rework_share: total ? reworkTokens / total : null,
    average_time: measured.length ? {
      working_ms: stages.reduce((sum, row) => sum + row.working_ms, 0) / measured.length,
      waiting_ms: stages.reduce((sum, row) => sum + row.waiting_ms, 0) / measured.length,
    } : null,
    landed: currentIds.size,
    stages,
  };
}
