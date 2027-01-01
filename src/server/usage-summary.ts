import { ForemanError, type RunReceipt, type Usage } from '../core/types.ts';
import { cacheByModel, newTokens, periodFigures, type Period, type TaskHistory } from './usage-trends.ts';
import { completedStageTimes } from './task-stages.ts';

export { newTokens };

type Group = { k: string; runs: number; i: number; c: number; o: number };

export function summarizeUsage(usage: Usage[], timeZone: string | undefined) {
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new ForemanError('Choose a valid time zone for usage.');
  }
  const days = new Map<string, Group>(), models = new Map<string, Group>();
  const tasks = new Map<string, Group & { project: string }>();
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
    cache: cacheByModel(usage),
    totals,
  };
}

export async function usageHeadlines(
  history: TaskHistory[], usage: Usage[], period: Period, projects: { id: string; foreman: boolean }[],
  readRuns: (id: string) => Promise<RunReceipt[]>,
) {
  const tokens = new Map<string, number>();
  for (const run of usage) tokens.set(run.task, (tokens.get(run.task) ?? 0) + newTokens(run));
  const groups = [false, true].flatMap(foreman => {
    const ids = new Set(projects.filter(p => p.foreman === foreman).map(p => p.id));
    if (!ids.size) return [];
    const tasks = history.filter(({ task }) => ids.has(task.project));
    return [{ foreman, ...periodFigures(tasks, tokens, period) }];
  });

  const measured: ReturnType<typeof completedStageTimes>[] = [];
  await Promise.all(history.map(async ({ task, events }) => {
    if (task.kind) return;
    const index = events.findLastIndex(event => event.data.to === 'done' && event.data.action === 'landed'
      && Date.parse(event.t) >= period.since && Date.parse(event.t) <= period.until);
    if (index < 0) return;
    const at = events[index].t, runs = await readRuns(task.id);
    measured.push(completedStageTimes({ ...task, state: 'done', updated: at }, events.slice(0, index + 1),
      runs.filter(run => Date.parse(run.started) <= Date.parse(at))));
  }));
  const stages = measured[0]?.map(({ name }, index) => measured.reduce((sum, row) => ({
    name, working_ms: sum.working_ms + row[index].working_ms, waiting_ms: sum.waiting_ms + row[index].waiting_ms,
  }), { name, working_ms: 0, waiting_ms: 0 })) ?? [];
  return { groups, stages };
}

export function usageReadings(current: Usage[], history: Usage[], from: number, taskIds: Set<string>) {
  type Tokens = Pick<Usage['tokens'], 'input' | 'cached'>;
  const key = (run: Usage) => JSON.stringify([run.agent, run.step]);
  const prior = new Map<string, Tokens>();
  const groups = new Map<string, { agent: Usage['agent']; step: Usage['step']; total: Tokens; first: Tokens }>();
  const tasks = new Map<string, { task: string; project: string; runs: number }>();
  const sum = (total: Tokens, tokens: Tokens) => {
    total.input += tokens.input;
    total.cached += tokens.cached;
  };
  for (const run of history) {
    const at = Date.parse(run.started);
    if (at < from && at >= from - 30 * 86400_000) {
      const id = key(run), total = prior.get(id) ?? { input: 0, cached: 0 };
      sum(total, run.tokens);
      prior.set(id, total);
    }
  }
  for (const run of current) {
    const id = key(run);
    const group = groups.get(id) ?? { agent: run.agent, step: run.step, total: { input: 0, cached: 0 }, first: { input: 0, cached: 0 } };
    sum(group.total, run.tokens);
    if (run.agent === 'claude' && run.tokens.first_request) sum(group.first, run.tokens.first_request);
    groups.set(id, group);
    if (taskIds.has(run.task)) {
      const task = tasks.get(run.task) ?? { task: run.task, project: run.project, runs: 0 };
      task.runs++;
      tasks.set(run.task, task);
    }
  }
  const ratio = (tokens?: Tokens) => tokens?.input ? tokens.cached / tokens.input : null;
  const cache = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([id, group]) => {
    const rate = ratio(group.total), baseline = ratio(prior.get(id));
    return { agent: group.agent, step: group.step, rate, baseline, first: ratio(group.first),
      low: rate !== null && baseline !== null && rate <= baseline - 0.1 + Number.EPSILON };
  });
  const ranked = [...tasks.values()].sort((a, b) => a.runs - b.runs || a.task.localeCompare(b.task));
  const middle = (ranked.length - 1) / 2;
  return { cache, runs: {
    median: ranked.length ? (ranked[Math.floor(middle)].runs + ranked[Math.ceil(middle)].runs) / 2 : null,
    p90: ranked[Math.ceil(ranked.length * 0.9) - 1]?.runs ?? null,
    above15: ranked.reverse().filter(task => task.runs > 15),
  } };
}
