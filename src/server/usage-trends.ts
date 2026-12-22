import { ForemanError, type Usage, type RunReceipt } from '../core/types.ts';

export const newTokens = (run: RunReceipt) => run.tokens.input - run.tokens.cached + run.tokens.output;
export type Landing = { id: string; at: string; stages: { name: string; working_ms: number; waiting_ms: number }[] };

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

export function periodFigures(runs: Usage[], landings: Landing[], rework: Set<Usage>) {
  const ids = new Set(landings.map(landing => landing.id));
  let total = 0, fixes = 0, landed = 0;
  for (const run of runs) {
    const count = newTokens(run);
    total += count;
    if (rework.has(run)) fixes += count;
    if (ids.has(run.task)) landed += count;
  }
  const times = landings.map(landing => landing.stages.reduce((total, stage) => ({
    working_ms: total.working_ms + stage.working_ms,
    waiting_ms: total.waiting_ms + stage.waiting_ms,
  }), { working_ms: 0, waiting_ms: 0 }));
  const median = (key: 'working_ms' | 'waiting_ms') => {
    const values = times.map(time => time[key]).sort((a, b) => a - b);
    return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  };
  return {
    new_tokens: total, tokens_per_landed: ids.size ? landed / ids.size : null, rework_share: total ? fixes / total : null,
    median_time: times.length ? { working_ms: median('working_ms'), waiting_ms: median('waiting_ms') } : null,
    cache: cacheByModel(runs),
  };
}

export function trendDays(runs: Usage[], landings: Landing[], rework: Set<Usage>, period: { since: number; until: number; tz?: string }) {
  let calendar: Intl.DateTimeFormat;
  try { calendar = new Intl.DateTimeFormat('sv-SE', { timeZone: period.tz, year: 'numeric', month: '2-digit', day: '2-digit' }); }
  catch { throw new ForemanError('Choose a valid time zone for usage.'); }
  const dayOf = (at: string | number) => calendar.format(new Date(at));
  const end = Date.parse(dayOf(period.until));
  const day = 86400000;
  let start = end - 29 * day;
  if (Number.isFinite(period.since)) start = Math.max(start, Date.parse(dayOf(period.since)));
  const dailyRuns = Map.groupBy(runs.filter(run => Date.parse(run.started) >= start - day), run => dayOf(run.started));
  const dailyLandings = Map.groupBy(landings, landing => dayOf(landing.at));
  const series = [];
  for (let at = start; at <= end; at += day) {
    const date = new Date(at).toISOString().slice(0, 10);
    series.push({ date, ...periodFigures(dailyRuns.get(date) ?? [], dailyLandings.get(date) ?? [], rework) });
  }
  return series;
}
