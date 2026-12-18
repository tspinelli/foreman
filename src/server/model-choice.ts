import { createHash } from 'node:crypto';
import { modelCatalog, type ModelCatalog } from '../core/models.ts';
import { TASK_CATEGORIES, type Category } from '../core/task-kinds.ts';
import { supportedRule } from '../core/validation.ts';
import type { ForemanStore, ModelRule, Project } from '../core/index.ts';
import { modelRule, retryModels, retryTier } from '../worker/config.ts';
import { median, taskSamples } from './insights.ts';

type Sample = ReturnType<typeof taskSamples>[number];
const steps = ['plan', 'execute', 'review'] as const;

export function outcomeGroup(samples: Sample[], rule: ModelRule) {
  const tasks = samples.length;
  const count = (value: (s: Sample) => number) => samples.reduce((n, s) => n + value(s), 0);
  const findings = count(s => s.review_found);
  const recorded = count(s => s.overruled === null ? 0 : s.review_found);
  return { rule, tasks, median_tokens: median(samples.map(s => s.total)), accepted: count(s => Number(s.accepted)) / tasks,
    stuck: count(s => Number(s.stuck)) / tasks, fixes: count(s => s.fixes) / tasks,
    review_fixed: findings ? count(s => s.review_fixed) / findings : null,
    overruled: recorded ? count(s => s.overruled ?? 0) / recorded : null,
    duration_ms: median(samples.flatMap(s => s.duration_ms === null ? [] : [s.duration_ms])) };
}

type Group = ReturnType<typeof outcomeGroup>;
const measures = [
  ['accepted', 1, 'more tasks were accepted without changes'],
  ['stuck', -1, 'fewer tasks got stuck'],
  ['fixes', -1, 'tasks needed fewer fix rounds'],
] as const;

function lead(a: Group, b: Group) {
  return measures.find(([key]) => a[key] !== b[key]);
}

function lower(from: ModelRule, to: ModelRule, catalog: ModelCatalog, step: typeof steps[number]) {
  // Automatic can reach high on any step. Compare against the lowest level it can select.
  const effort = { low: 0, medium: 1, high: 2, auto: 2 };
  const minimum = step === 'execute' ? effort.low : step === 'plan' ? effort.medium : effort.high;
  if (from.effort !== to.effort && (to.effort === 'auto' ? minimum : effort[to.effort ?? 'medium']) < effort[from.effort ?? 'medium']) return true;
  if (from.agent === to.agent && from.model === to.model) return false;
  const rank = (rule: ModelRule) => retryTier(rule.agent, rule.model) / (rule.agent === 'claude' ? 3 : 2);
  if (rank(from) < 0 || rank(to) < 0) return true;
  const order = retryModels(catalog, from.agent);
  return from.agent === to.agent ? !order.includes(from.model) || order.indexOf(to.model) < order.indexOf(from.model) : rank(to) < rank(from);
}

export function sameRule(a: ModelRule, b: ModelRule) {
  return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
}

export function ruleEffort(sample: Sample) {
  if (!sample.effort || sample.source === 'default') return undefined;
  return sample.source === 'auto' ? 'auto' : sample.effort;
}

export function recommend(groups: Group[], current: ModelRule, catalog: ModelCatalog, small = current, step: typeof steps[number] = 'execute') {
  const rules = sameRule(current, small) ? [current] : [current, small];
  const eligible = groups.filter(g => supportedRule(g.rule, catalog));
  const shortage = (rule: ModelRule, count: number) => ({ recommended: null,
    reason: `Not enough evidence yet: needs ${count} more ${count === 1 ? 'task' : 'tasks'} on ${rule.model || rule.agent} ${rule.effort === 'auto' ? 'automatic' : rule.effort ?? 'default'}.` });
  const bases: Group[] = [];
  for (const rule of rules) {
    const group = groups.find(g => sameRule(g.rule, rule));
    if (!group || group.tasks < 15) return shortage(rule, 15 - (group?.tasks ?? 0));
    bases.push(group);
  }
  const others = eligible.filter(g => !bases.includes(g)).sort((a, b) => b.tasks - a.tasks);
  if (!others.length) return { recommended: null, reason: 'Not enough evidence yet: needs 15 more tasks on another supported rule.' };
  if (others[0].tasks < 15) return shortage(others[0].rule, 15 - others[0].tasks);
  const leaders = others.filter(g => g.tasks >= 15 && bases.every(base => {
    const measure = lead(g, base);
    return measure && measure[1] * (g[measure[0]] - base[measure[0]]) > 0;
  }));
  let shortfall: ReturnType<typeof shortage> | undefined;
  let tied = leaders.filter(g => bases.every(base => {
    if (!lower(base.rule, g.rule, catalog, step)) return true;
    const fewer = base.tasks < g.tasks ? base : g;
    if (fewer.tasks < 25) {
      shortfall ??= shortage(fewer.rule, 25 - fewer.tasks);
      return false;
    }
    return g.accepted - base.accepted >= 0.15 - Number.EPSILON;
  }));
  if (!tied.length) return shortfall ?? { recommended: null, reason: 'No alternative has the required lead.' };
  // Only break ties between alternatives that already beat every current rule.
  for (const [key, direction] of measures) {
    const best = Math.max(...tied.map(g => direction * g[key]));
    tied = tied.filter(g => direction * g[key] === best);
  }
  for (const key of ['duration_ms', 'median_tokens'] as const) {
    if (tied.some(g => g[key] == null)) continue;
    const best = Math.min(...tied.map(g => g[key]!));
    tied = tied.filter(g => g[key] === best);
  }
  if (tied.length !== 1) return { recommended: null, reason: 'No clear preference between alternatives.' };
  return { recommended: tied[0].rule, reason: `Choose this setting because ${lead(tied[0], bases[0])![2]}.` };
}

export async function modelChoices(store: ForemanStore, id?: string) {
  const [settings, project, catalog, tasks] = await Promise.all([store.readSettings(), id ? store.getProject(id) : {} as Project,
    modelCatalog(store, false, true), store.listTasks(id)]);
  const buckets = new Map<string, Map<string, Sample[]>>();
  const excluded = new Map<string, { guessed: number; environment: number; provider: number }>();
  const now = Date.now();
  for (const task of tasks) {
    if (task.state !== 'done') continue;
    const [runs, events, reviews] = await Promise.all([store.readRuns(task.id), store.readEvents(task.id), store.readReviews(task.id)]);
    if (events.some(e => e.type === 'cancelled' || e.data.action === 'cancel')) continue;
    const environment = events.some(e => e.type === 'environment' || e.data.kind === 'environment' || e.data.outcome === 'environment');
    const provider = runs.some(r => r.fallback) || events.some(e => ['allowance-fallback', 'limit-paused', 'upgrade-paused', 'limit-resumed'].includes(e.type));
    const samples = taskSamples(task, runs, events, reviews);
    for (const sample of samples) {
      const age = now - Date.parse(sample.started);
      if (!(age >= 0 && age <= 30 * 86400000)) continue;
      if (sample.step === 'review' && sample.source === 'auto' && sample.effort === 'low') continue;
      if (sample.step === 'research' && samples.some(other => other.step === 'plan')) continue;
      const step = sample.step === 'research' ? 'plan' : sample.step === 'code' ? 'execute' : sample.step;
      if (!steps.some(s => s === step)) continue;
      const key = sample.category + ':' + step;
      if (sample.guessed || environment || provider) {
        const counts = excluded.get(key) ?? { guessed: 0, environment: 0, provider: 0 };
        counts[sample.guessed ? 'guessed' : environment ? 'environment' : 'provider']++;
        excluded.set(key, counts);
        continue;
      }
      const bucket = buckets.get(key) ?? new Map<string, Sample[]>();
      buckets.set(key, bucket);
      const option = JSON.stringify([sample.agent, sample.model, ruleEffort(sample)]);
      const group = bucket.get(option) ?? [];
      group.push(sample); bucket.set(option, group);
    }
  }
  return (Object.keys(TASK_CATEGORIES) as Category[]).flatMap(category => steps.map(step => {
    const resolvedStep = step === 'execute' ? 'code' : category === 'research' && step === 'plan' ? 'research' : step;
    const current = modelRule(settings, project, resolvedStep, undefined, category);
    const smallCurrent = modelRule(settings, project, resolvedStep, 'small', category);
    const source = project.model_rules_by_category?.[category]?.[step] ? 'Project rule for this kind' :
      settings.model_rules_by_category?.[category]?.[step] ? 'Global rule for this kind' :
      (project.model_rules?.[step] || resolvedStep === 'research' && project.model_rules?.research) ? 'General project rule' :
      (Array.isArray(settings.model_rules) ? settings.model_rules.some(r => r.step === (step === 'execute' ? 'code' : step)) : settings.model_rules[step]) ? 'General global rule' : 'Built-in default';
    const groups = [...(buckets.get(category + ':' + step)?.values() ?? [])].map(samples => {
      const { agent, model } = samples[0];
      return outcomeGroup(samples, { agent, model, effort: ruleEffort(samples[0]) });
    });
    const otherStep = step === 'execute' ? 'review' : 'code';
    const compatible = step === 'plan' ? groups : groups.filter(g => [undefined, 'small' as const].every(size =>
      modelRule(settings, project, otherStep, size, category).agent !== g.rule.agent));
    const result = recommend(compatible, current, catalog, smallCurrent, step);
    const hash = createHash('sha256').update(JSON.stringify([current, smallCurrent, result.recommended])).digest('hex').slice(0, 24);
    const key = result.recommended && (!sameRule(result.recommended, current) || !sameRule(result.recommended, smallCurrent)) ? `outcome-v1:${id ?? 'global'}:${category}:${step}:${hash}` : null;
    return { category, label: TASK_CATEGORIES[category], step, current, smallCurrent, source, groups, excluded: excluded.get(category + ':' + step) ?? { guessed: 0, environment: 0, provider: 0 }, ...result, key };
  }));
}
