import { createHash } from 'node:crypto';
import { modelCatalog, type ModelCatalog } from '../core/models.ts';
import { TASK_CATEGORIES, type Category } from '../core/task-kinds.ts';
import { supportedRule } from '../core/validation.ts';
import type { ForemanStore, ModelRule, Project } from '../core/index.ts';
import { modelRule, retryTier } from '../worker/config.ts';
import { median, taskSamples } from './insights.ts';

type Sample = ReturnType<typeof taskSamples>[number];
const steps = ['plan', 'execute', 'review'] as const;

export function outcomeGroup(samples: Sample[], rule: ModelRule) {
  const tasks = samples.length;
  const count = (value: (s: Sample) => number) => samples.reduce((n, s) => n + value(s), 0);
  const findings = count(s => s.review_found);
  const recorded = count(s => s.overruled === null ? 0 : s.review_found);
  return { rule, tasks, guessed: count(s => Number(s.guessed)), accepted: count(s => Number(s.accepted)) / tasks,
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
  ['review_fixed', 1, 'more review findings led to a fix'],
  ['overruled', -1, 'fewer review findings were overruled'],
] as const;

export function bestOutcomes(groups: Group[]) {
  let tied = groups;
  let reason = '';
  for (const [key, direction, explanation] of measures) {
    if (tied.some(g => g[key] === null)) continue;
    const best = Math.max(...tied.map(g => direction * g[key]!));
    const leaders = tied.filter(g => best - direction * g[key]! <= 0.1 + Number.EPSILON);
    if (leaders.length < tied.length) reason = explanation;
    tied = leaders;
    if (tied.length === 1) break;
  }
  return { tied, reason };
}

export function sameRule(a: ModelRule, b: ModelRule) {
  return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
}

export function ruleEffort(sample: Sample) {
  if (!sample.effort || sample.source === 'default') return undefined;
  return sample.source === 'auto' ? 'auto' : sample.effort;
}

export function recommend(groups: Group[], current: ModelRule, catalog: ModelCatalog) {
  const eligible = groups.filter(g => g.tasks >= 5 && supportedRule(g.rule, catalog));
  if (eligible.length < 2)
    return { recommended: null, reason: 'Not enough evidence yet.' };
  let { tied, reason } = bestOutcomes(eligible);
  if (tied.length > 1 && tied.every(g => g.duration_ms !== null)) {
    const fastest = Math.min(...tied.map(g => g.duration_ms!));
    const leaders = tied.filter(g => g.duration_ms! <= fastest * 1.1);
    if (leaders.length < tied.length) reason = 'similar outcomes made faster median first run the tie-break';
    tied = leaders;
  }
  if (tied.length > 1 && tied.every(g => retryTier(g.rule.agent, g.rule.model) >= 0)) {
    const lightest = Math.min(...tied.map(g => retryTier(g.rule.agent, g.rule.model)));
    const leaders = tied.filter(g => retryTier(g.rule.agent, g.rule.model) === lightest);
    if (leaders.length < tied.length) reason = 'similar outcomes and completion times made the lighter model the tie-break';
    tied = leaders;
  }
  const winner = tied.length === 1 ? tied[0] : tied.find(g => sameRule(g.rule, current));
  if (!winner) return { recommended: null, reason: 'The outcomes and tie-breaks give no clear preference.' };
  return { recommended: winner.rule, reason: reason ? `Choose this setting because ${reason}.` : 'Keep the current setting because the outcomes and tie-breaks are indistinguishable.' };
}

export async function modelChoices(store: ForemanStore, id?: string) {
  const [settings, project, catalog, tasks] = await Promise.all([store.readSettings(), id ? store.getProject(id) : {} as Project,
    modelCatalog(store, false, true), store.listTasks(id)]);
  const buckets = new Map<string, Map<string, Sample[]>>();
  for (const task of tasks) {
    if (task.state !== 'done' && task.state !== 'cancelled') continue;
    const [runs, events, reviews] = await Promise.all([store.readRuns(task.id), store.readEvents(task.id), store.readReviews(task.id)]);
    const samples = taskSamples(task, runs, events, reviews);
    for (const sample of samples) {
      if (sample.fallback) continue;
      if (sample.step === 'review' && sample.source === 'auto' && sample.effort === 'low') continue;
      if (sample.step === 'research' && samples.some(other => other.step === 'plan')) continue;
      const step = sample.step === 'research' ? 'plan' : sample.step === 'code' ? 'execute' : sample.step;
      if (!steps.some(s => s === step)) continue;
      const key = sample.category + ':' + step;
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
    const result = recommend(compatible, current, catalog);
    const hash = createHash('sha256').update(JSON.stringify([current, smallCurrent, result.recommended])).digest('hex').slice(0, 24);
    const key = result.recommended && (!sameRule(result.recommended, current) || !sameRule(result.recommended, smallCurrent)) ? `outcome-v1:${id ?? 'global'}:${category}:${step}:${hash}` : null;
    return { category, label: TASK_CATEGORIES[category], step, current, smallCurrent, source, groups, ...result, key };
  }));
}
