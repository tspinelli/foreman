import { projectMapSummary } from '../core/map-usage.ts';
import { createHash } from 'node:crypto';
import type { ForemanStore } from '../core/store.ts';
import { textFile } from '../core/files.ts';
import { modelCatalog } from '../core/models.ts';
import { modelRule } from '../worker/config.ts';
import type { ModelRule, TaskEvent, Usage } from '../core/types.ts';
import { ForemanError } from '../core/types.ts';

export type TuningChange = { scope: 'small' | 'all'; step: 'plan' | 'execute' | 'review'; from: ModelRule; to: ModelRule };
export type Suggestion = { title: string; why: string; hint?: boolean; project?: string; project_name?: string; saving_estimate?: string; action?: { href: string }; apply?: { project: string; key: string; changes: TuningChange[] } };
const tokens = (u: Usage) => u.tokens.input - u.tokens.cached + u.tokens.output;
const percent = (share: number) => `${Math.round(share * 100)}%`;
const count = (n: number) => n.toLocaleString('en-US');
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const ownerChange = (e: TaskEvent) => e.type === 'request-changes' || e.data.from === 'ready' && e.data.to === 'queued';
const failedGate = (e: TaskEvent) => e.type === 'check-failed' || e.type === 'gate-finished' && e.data.status === 'failed';
/** Model hints require five runs per option and success within ten percentage points.
 * Cost tiers are a heuristic, not prices; success excludes fixes and owner rework. */
const MIN_RUNS = 5, MARGIN = 0.1;
const costTier = (model: string) => /haiku|mini/i.test(model) ? 0 : /sonnet/i.test(model) ? 1 : /opus|astra/i.test(model) ? 2 : -1;

/** All suggestions are observations, never settings writes. Rules and thresholds:
 * - Small-task plan/review on Opus or Astra: >=3 runs and >=10% of all new tokens.
 *   Estimate is tokens eligible for a lighter model, not a claimed price reduction.
 * - Low cache reuse per step: >=3 runs, >=10,000 input tokens, cached/input <20%.
 * - Dominant failing gate: >=2 failures that led to code fixes, >50% of such fixes.
 * - Owner changes: >=3 requests on one task in the selected period.
 * - Chat/rule helpers: >=3 runs and >30% of all new tokens.
 * At most five suggestions, in that order. No evidence means no suggestion.
 * Fixes are code runs following a recorded gate failure, consumed once per failure.
 * Owner-change/retry attempts last until ready/done/cancelled; owner changes and
 * fixes count as rework, retries alone do not imply that earlier code was wrong.
 * Counts overlap (a fix in a retried attempt can be both). Each token counts once.
 */
export async function usageInsights(store: ForemanStore, filters: { project?: string; days?: string | null } = {}) {
  const days = filters.days == null || filters.days === '' ? 14 : Number(filters.days);
  if (!Number.isInteger(days) || days < 0 || days > 36500) throw new ForemanError('Choose a whole number of days from 0 to 36500. Use 0 for all time.');
  if (filters.project) await store.getProject(filters.project);
  const until = Date.now(), localStart = new Date(until);
  localStart.setHours(0, 0, 0, 0); localStart.setDate(localStart.getDate() - days + 1);
  const since = days ? +localStart : -Infinity;
  const usage = await store.readUsage({ project: filters.project, ...(days ? { from: new Date(since).toISOString() } : {}), to: new Date(until).toISOString() });
  const tasks = await store.listTasks(filters.project), projects = await store.listProjects();
  const byTask = new Map(tasks.map(t => [t.id, t])), names = new Map(projects.map(p => [p.id, p.name]));
  const total = usage.reduce((n, u) => n + tokens(u), 0), input = usage.reduce((n, u) => n + u.tokens.input, 0), cached = usage.reduce((n, u) => n + u.tokens.cached, 0);
  const breakdown = (key: (u: Usage) => string, labelFor: (key: string) => string = key => key) => {
    const groups = new Map<string, number>();
    for (const u of usage) groups.set(key(u), (groups.get(key(u)) ?? 0) + tokens(u));
    return [...groups].map(([key, new_tokens]) => ({ label: labelFor(key), new_tokens, share: total ? new_tokens / total : 0 })).sort((a, b) => b.new_tokens - a.new_tokens || a.label.localeCompare(b.label));
  };
  const flags = new Map<Usage, { fix: boolean; retry: boolean; owner: boolean }>(), gates = new Map<string, number>();
  const usageByTask = new Map<string, Usage[]>();
  for (const u of usage) {
    const own = usageByTask.get(u.task) ?? [];
    own.push(u); usageByTask.set(u.task, own);
  }
  const ids = [...usageByTask.keys()].filter(id => byTask.has(id));
  const history = new Map(await Promise.all(ids.map(async id => [id, { events: await store.readEvents(id), runs: await store.readRuns(id) }] as const)));
  let changesTask: { title: string; changes: number; project: string } | undefined;
  for (const id of ids) {
    const own = [...usageByTask.get(id)!].sort((a, b) => a.started.localeCompare(b.started) || a.run - b.run);
    const { events, runs } = history.get(id)!;
    events.sort((a, b) => a.t.localeCompare(b.t));
    // Include earlier runs so a failure consumed before the date window is not attributed twice.
    const starts = new Map(runs.map(r => [`${r.run}:${r.started}`, { ...r, selected: undefined as Usage | undefined }]));
    for (const u of own) starts.set(`${u.run}:${u.started}`, { ...u, selected: u });
    let cursor = 0, owner = false, retry = false, pending: string | undefined;
    for (const u of [...starts.values()].sort((a, b) => a.started.localeCompare(b.started) || a.run - b.run)) {
      while (cursor < events.length && events[cursor].t <= u.started) {
        const e = events[cursor++];
        if (['ready', 'done', 'cancelled'].includes(e.type)) { owner = false; retry = false; pending = undefined; }
        if (ownerChange(e)) owner = true;
        if (e.type === 'retried') { retry = true; pending = undefined; }
        if (failedGate(e)) pending = typeof e.data.gate === 'string' ? e.data.gate : 'Project checks';
      }
      const fix = !!pending && (u.step === 'code' || u.step === 'chat' && u.chat_step === 'code');
      if (u.selected) {
        flags.set(u.selected, { fix, owner, retry });
        if (fix) gates.set(pending!, (gates.get(pending!) ?? 0) + 1);
      }
      if (fix) pending = undefined;
    }
    const changes = events.filter(e => ownerChange(e) && Date.parse(e.t) >= since && Date.parse(e.t) <= until).length;
    if (changes >= 3 && (!changesTask || changes > changesTask.changes)) changesTask = { title: byTask.get(id)!.title, changes, project: byTask.get(id)!.project };
  }
  const reworkTokens = usage.reduce((n, u) => n + (flags.get(u)?.fix || flags.get(u)?.owner ? tokens(u) : 0), 0);
  const stepModels = new Map<string, { step: string; model: string; effort: string | null; receipts: Usage[] }>();
  for (const u of usage) {
    const step = u.step === 'chat' ? u.chat_step ?? u.step : u.step, model = `${u.agent} ${u.model || 'default'}`;
    const effort = (u.usage as (Usage['usage'] & { effort?: string }))?.effort ?? null;
    const key = JSON.stringify([step, model, effort]);
    const group = stepModels.get(key) ?? { step, model, effort, receipts: [] };
    group.receipts.push(u); stepModels.set(key, group);
  }
  const by_step_model = [...stepModels.values()].map(({ receipts, ...group }) => {
    const costs = receipts.map(u => u.usage?.total_cost_usd).filter((n): n is number => typeof n === 'number' && n > 0);
    const turns = receipts.map(u => u.usage?.num_turns).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
    const completed = receipts.filter(u => ['done', 'cancelled'].includes(byTask.get(u.task)?.state ?? ''));
    return { ...group, runs: receipts.length, cost_runs: costs.length, median_cost: median(costs),
      total_cost: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
      median_output: median(receipts.map(u => u.tokens.output)), median_turns: median(turns),
      success_rate: completed.length ? completed.filter(u => byTask.get(u.task)?.state === 'done' && !flags.get(u)?.fix && !flags.get(u)?.owner).length / completed.length : null };
  }).sort((a, b) => a.step.localeCompare(b.step) || b.runs - a.runs);
  const taskTotals = ids.map(id => {
    const own = usageByTask.get(id)!;
    return { id, title: byTask.get(id)!.title, new_tokens: own.reduce((n, u) => n + tokens(u), 0), runs: own.length,
      fix_rounds: own.filter(u => flags.get(u)?.fix).length, retries: own.filter(u => flags.get(u)?.retry).length,
      reviews: own.filter(u => u.step === 'review' || u.step === 'security' || u.step === 'chat' && ['review', 'security'].includes(u.chat_step ?? '')).length };
  }).sort((a, b) => b.new_tokens - a.new_tokens || a.title.localeCompare(b.title)).slice(0, 10);
  const suggestions: Suggestion[] = [];
  const settings = await store.readSettings(), catalog = await modelCatalog(store);
  for (const project of projects.filter(p => !filters.project || p.id === filters.project)) {
    const own = usage.filter(u => u.project === project.id), projectTotal = own.reduce((n, u) => n + tokens(u), 0);
    const smallStrong = own.filter(u => byTask.get(u.task)?.size === 'small' && ['plan', 'review'].includes(u.step) && /opus|astra/i.test(u.model));
    const strongTokens = smallStrong.reduce((n, u) => n + tokens(u), 0);
    if (smallStrong.length < 3 || !projectTotal || strongTokens / projectTotal < 0.1) continue;
    const changes: TuningChange[] = [];
    const runsFor = (step: string, from: ModelRule) => smallStrong.filter(u => u.step === step && u.agent === from.agent && u.model === from.model);
    for (const step of ['plan', 'review'] as const) {
      const from = modelRule(settings, project, step, 'small');
      if (step === 'review' && from.agent === modelRule(settings, project, 'code', 'small').agent) continue;
      if (!runsFor(step, from).length) continue;
      const list = catalog[from.agent];
      const lighter = from.agent === 'claude' && /opus/i.test(from.model) ? list.find(m => m.id === 'sonnet') :
        from.agent === 'codex' && /astra/i.test(from.model) ? list.find(m => m.id && /everyday|workhorse/i.test(m.about) && m.id !== from.model) : undefined;
      if (lighter && project.model_rules_small?.[step]?.model !== lighter.id) changes.push({ scope: 'small', step, from, to: { agent: from.agent, model: lighter.id } });
    }
    if (!changes.length) continue;
    const changeTokens = changes.reduce((n, change) => n + runsFor(change.step, change.from).reduce((sum, u) => sum + tokens(u), 0), 0);
    const dismissed: string[] = JSON.parse(await textFile(await store.path('projects', project.id, 'tuning.json'), '{}')).dismissed ?? [];
    if (changes.length && changes.every(c => dismissed.includes(`rules-target:${c.scope}:${c.step}:${c.to.agent}:${c.to.model}`))) continue;
    suggestions.push({ title: 'Try a lighter model for small tasks', project: project.id, project_name: project.name,
      why: changes.map(change => {
        const runs = runsFor(change.step, change.from);
        return `${change.step === 'plan' ? 'Planning' : 'Review'} on small tasks: ${runs.length} runs on ${change.from.model} used ${count(runs.reduce((n, u) => n + tokens(u), 0))} new tokens; switch to ${change.to.model}.`;
      }).join(' ') + ` Together ${percent(changeTokens / projectTotal)} of this project's new tokens in the period.`,
      saving_estimate: `${count(changeTokens)} tokens could move to a lighter model. Token counts alone cannot predict the cost saving.`,
      action: { href: `/p/${encodeURIComponent(project.id)}/settings` },
      ...(changes.length ? { apply: { project: project.id, key: `lighter-small-v1:${days}:${createHash('sha256').update(JSON.stringify(changes)).digest('hex').slice(0, 24)}`, changes } } : {}) });
  }
  for (const step of [...new Set(usage.map(u => u.step))]) {
    const own = usage.filter(u => u.step === step), i = own.reduce((n, u) => n + u.tokens.input, 0), c = own.reduce((n, u) => n + u.tokens.cached, 0);
    if (own.length >= 3 && i >= 10000 && c / i < 0.2) suggestions.push({ title: `Reuse more context in ${step}`, why: `Only ${percent(c / i)} of ${count(i)} input tokens were cached across ${own.length} ${step} runs. Keep repeated instructions stable and review lengthy project context.` });
  }
  const fixCount = [...gates.values()].reduce((a, b) => a + b, 0), topGate = [...gates].sort((a, b) => b[1] - a[1])[0];
  if (topGate && topGate[1] >= 2 && topGate[1] / fixCount > 0.5) suggestions.push({ title: `Check ${topGate[0]} earlier`, why: `${topGate[0]} caused ${topGate[1]} of ${fixCount} fix rounds (${percent(topGate[1] / fixCount)}). Add its expectations to the task before work starts.`, action: { href: filters.project ? `/p/${encodeURIComponent(filters.project)}/settings` : '/settings' } });
  if (changesTask) suggestions.push({ title: 'Stop at the plan for similar work', project: changesTask.project, project_name: names.get(changesTask.project) ?? changesTask.project, why: `“${changesTask.title}” needed ${changesTask.changes} owner change requests in this period. Agree on the expected behavior before starting similar tasks.`, action: { href: `/p/${encodeURIComponent(changesTask.project)}/settings` } });
  const helpers = usage.filter(u => u.step === 'chat' || /rule.?helper|rules?[:_-]/i.test(u.task)), helperTokens = helpers.reduce((n, u) => n + tokens(u), 0);
  if (helpers.length >= 3 && total && helperTokens / total > 0.3) suggestions.push({ title: 'Review time spent in chat and rule help', why: `${helpers.length} helper runs used ${count(helperTokens)} new tokens (${percent(helperTokens / total)} of this period). Put recurring answers in short project notes.` });
  const models = new Map<string, { step: string; agent: string; model: string; tier: number; runs: number; successes: number }>();
  for (const u of usage) {
    const tier = costTier(u.model);
    if (tier < 0) continue;
    const step = u.step === 'chat' ? u.chat_step ?? u.step : u.step;
    const key = JSON.stringify([step, u.agent, u.model]);
    const group = models.get(key) ?? { step, agent: u.agent, model: u.model, tier, runs: 0, successes: 0 };
    group.runs++;
    if (u.exit === 0 && !flags.get(u)?.fix && !flags.get(u)?.owner) group.successes++;
    models.set(key, group);
  }
  const eligible = [...models.values()].filter(m => m.runs >= MIN_RUNS).sort((a, b) => a.tier - b.tier || a.model.localeCompare(b.model));
  const hinted = new Set<string>();
  for (const cheaper of eligible) {
    if (hinted.has(cheaper.step)) continue;
    const pricier = eligible.find(m => m.step === cheaper.step && m.agent === cheaper.agent && m.tier > cheaper.tier && cheaper.successes / cheaper.runs >= m.successes / m.runs - MARGIN);
    if (!pricier) continue;
    suggestions.push({ title: `Try ${cheaper.model} for ${cheaper.step}`, why: `${cheaper.runs} runs at ${percent(cheaper.successes / cheaper.runs)} success vs ${pricier.runs} runs at ${percent(pricier.successes / pricier.runs)} with ${pricier.model}. Model cost tiers are estimates; settings stay unchanged.`, hint: true });
    hinted.add(cheaper.step);
  }
  const fixKeys = new Set([...flags].filter(([, f]) => f.fix).map(([u]) => JSON.stringify([u.task, u.run, u.started])));
  return { ...(filters.project ? { project_map: await projectMapSummary(store, filters.project, since, until, fixKeys) } : {}), totals: { runs: usage.length, new_tokens: total, cached_share: input ? cached / input : 0 },
    by_step_model, by_size: breakdown(u => byTask.get(u.task)?.size ?? 'helper'),
    by_step: breakdown(u => u.step), by_model: breakdown(u => `${u.agent} ${u.model || 'default'}`), by_project: breakdown(u => u.project, id => names.get(id) ?? id), tasks: taskTotals,
    rework: { fix_rounds: [...flags.values()].filter(f => f.fix).length, new_tokens: reworkTokens, share: total ? reworkTokens / total : 0, first_pass_tokens: total - reworkTokens, first_pass_share: total ? (total - reworkTokens) / total : 0 }, suggestions: [...suggestions.filter(s => s.project), ...suggestions.filter(s => !s.project).slice(0, 5)] };
}
