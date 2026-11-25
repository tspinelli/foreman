import { ForemanError, type Usage } from '../core/types.ts';

type Group = { k: string; runs: number; i: number; c: number; o: number };

export function summarizeUsage(usage: Usage[], timeZone?: string) {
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
    totals,
  };
}
