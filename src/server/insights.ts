import { findingOutcomes, reviewReport, reviewSamples } from './reviews.ts';
import { reviewSuggestions } from './review-suggestions.ts';
import { reworkReport } from './rework.ts';
import { contextLists, contextTrialReport, contextTrialState, type ContextSample } from '../core/context-trials.ts';
import { projectMapSummary } from '../core/map-usage.ts';
import { taskCategory } from '../core/task-kinds.ts';
import type { Category } from '../core/task-kinds.ts';
import { usagePeriod, type ForemanStore } from '../core/store.ts';
import { newTokens as tokens, usageHeadlines } from './usage-summary.ts';
import { modelCatalog } from '../core/models.ts';
import { providerState, usableRule } from '../worker/providers.ts';
import { modelRule, reviewRule } from '../worker/config.ts';
import type { ModelRule, Project, RunReceipt, Task, TaskEvent, ReviewRecord, Usage } from '../core/types.ts';
import { ForemanError } from '../core/types.ts';

export type TuningChange = { category?: Category; scope: 'small' | 'all'; step: 'plan' | 'execute' | 'review'; from: ModelRule; to: ModelRule };
export const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
export function testMinutes(history: { events: TaskEvent[] }[], since: number, until: number) {
  const groups = { before: { gate: [] as number[], landing: [] as number[] }, after: { gate: [] as number[], landing: [] as number[] } };
  for (const { events } of history) {
    let start: TaskEvent | undefined;
    for (const event of events) {
      if (event.data.gate !== 'tests') continue;
      if (event.type === 'gate-started') start = event;
      if (start && ['check-passed', 'check-failed'].includes(event.type)) {
        const time = Date.parse(event.t), from = Date.parse(start.t);
        if (time >= since && time <= until && time >= from) {
          const group = groups[start.data.test_speedup ? 'after' : 'before'];
          const landing = start.data.landing ?? start.text.endsWith(' at landing.');
          group[landing ? 'landing' : 'gate'].push((time - from) / 60000);
        }
        start = undefined;
      } else if (event.type === 'gate-finished') start = undefined;
    }
  }
  const measure = (values: number[]) => ({ median: median(values), runs: values.length });
  return {
    before: { gate: measure(groups.before.gate), landing: measure(groups.before.landing) },
    after: { gate: measure(groups.after.gate), landing: measure(groups.after.landing) },
  };
}
export function projectTestMinutes(history: { task: Pick<Task, 'project'>; events: TaskEvent[] }[], since: number, until: number) {
  type Sample = { running: number; waiting: number; runs: number; timed: number };
  const sample = (): Sample => ({ running: 0, waiting: 0, runs: 0, timed: 0 });
  const totals = new Map<string, { full: Sample[]; related: Sample[] }>();
  for (const { task, events } of history) {
    const project = totals.get(task.project) ?? { full: [], related: [] };
    const own = { full: sample(), related: sample() };
    let start: TaskEvent | undefined;
    let first: number | undefined, running = 0;
    const commands = new Map<string, number>();
    for (const event of events) {
      if (event.type === 'gate-started') {
        start = event.data.gate === 'tests' ? event : undefined;
        first = undefined;
        running = 0;
        commands.clear();
        continue;
      }
      if (!start) continue;
      const time = Date.parse(event.t);
      const { command, origin } = event.data;
      if (typeof command === 'string' && (origin === 'task-check' || origin === 'landing-check' || origin === 'landing-batch')) {
        if (event.type === 'stage-command-start') commands.set(command, time);
        if (event.type === 'stage-command-end') {
          const from = commands.get(command);
          if (from !== undefined && from >= Date.parse(start.t) && time >= from) {
            first ??= from;
            running += time - from;
            commands.delete(command);
          }
        }
      }
      if (event.data.gate !== 'tests') continue;
      if (event.type === 'check-passed' || event.type === 'check-failed') {
        const queued = Date.parse(start.t);
        if (time >= since && time <= until && time >= queued) {
          const full = start.text === 'Running the full test suite at landing.'
            || /\bRan ([1-9]\d*) of \1 test files\./.test(event.text);
          const group = own[start.data.narrow_tests && !full ? 'related' : 'full'];
          group.runs++;
          if (first !== undefined && !commands.size) {
            group.running += running / 60000;
            group.waiting += (first - queued) / 60000;
            group.timed++;
          }
        }
        start = undefined;
      } else if (event.type === 'gate-finished' || event.type === 'gate-skipped') start = undefined;
    }
    for (const mode of ['full', 'related'] as const) {
      if (own[mode].runs) project[mode].push(own[mode]);
    }
    if (project.full.length || project.related.length) totals.set(task.project, project);
  }
  const average = (values: Sample[]) => {
    if (!values.length) return null;
    const timed = values.filter(value => value.timed === value.runs);
    return {
      running: timed.length ? timed.reduce((sum, value) => sum + value.running, 0) / timed.length : null,
      waiting: timed.length ? timed.reduce((sum, value) => sum + value.waiting, 0) / timed.length : null,
      runs: values.reduce((sum, value) => sum + value.runs, 0) / values.length,
    };
  };
  return [...totals].map(([project, { full, related }]) => ({ project, full: average(full), related: average(related) }));
}
function landingMinutes(history: { events: TaskEvent[] }[], since: number, until: number) {
  const separate: number[] = [], together: number[] = [];
  for (const { events } of history) {
    let queued: number | undefined;
    for (const event of events) {
      const time = Date.parse(event.t);
      if (event.data.to === 'landing') queued = time;
      if (event.data.from !== 'landing') continue;
      if (queued !== undefined && time >= since && time <= until && time >= queued && event.data.action === 'landed') {
        (Array.isArray(event.data.batch) ? together : separate).push((time - queued) / 60000);
      }
      queued = undefined;
    }
  }
  const measure = (values: number[]) => ({ median: median(values), tasks: values.length });
  return { separate: measure(separate), together: measure(together) };
}

const ownerChange = (e: TaskEvent) => e.type === 'request-changes' || e.data.from === 'ready' && e.data.to === 'queued';
const failedGate = (e: TaskEvent) => e.type === 'check-failed' || e.type === 'gate-finished' && e.data.status === 'failed';
const MIN_RUNS = 5, MARGIN = 0.1;
export function* flaggedRuns<R extends RunReceipt>(runs: R[], events: TaskEvent[]) {
  events.sort((a, b) => a.t.localeCompare(b.t));
  let cursor = 0, owner = false, retry = false, pending: TaskEvent | undefined;
  for (const u of [...runs].sort((a, b) => a.started.localeCompare(b.started) || a.run - b.run)) {
    while (cursor < events.length && events[cursor].t <= u.started) {
      const e = events[cursor++];
      if (['ready', 'done', 'cancelled'].includes(e.type)) { owner = false; retry = false; pending = undefined; }
      if (ownerChange(e)) owner = true;
      if (e.type === 'retried') { retry = true; pending = undefined; }
      if (failedGate(e)) pending = e;
    }
    const fix = !!pending && (u.step === 'code' || u.step === 'chat' && u.chat_step === 'code');
    yield { run: u, fix, owner, retry, gate: pending ? typeof pending.data.gate === 'string' ? pending.data.gate : 'Project checks' : undefined, failure: pending };
    if (fix) pending = undefined;
  }
}

export function taskSamples(task: Task, runs: RunReceipt[], events: TaskEvent[], records: ReviewRecord[] = []) {
  const first = new Map<string, RunReceipt>();
  let total = 0, fixes = 0;
  for (const { run, fix } of flaggedRuns(runs, events)) {
    total += tokens(run);
    if (fix) fixes++;
    const step = run.step === 'chat' ? run.chat_step : run.step;
    const name = step === 'security' ? 'review' : step;
    if (name && !first.has(name)) first.set(name, run);
  }
  const accepted = task.state === 'done' && !fixes && !events.some(e => ownerChange(e) || ['change-plan', 'replan', 'plan-wrong'].includes(e.type));
  const { category, source } = taskCategory(task);
  const stuck = events.some(e => e.type === 'stuck' || e.data.to === 'stuck');
  return [...first].map(([step, run]) => {
    const elapsed = Date.parse(run.ended ?? '') - Date.parse(run.started);
    const nextReview = runs.filter(r => r.started > run.started && ['review', 'security'].includes(r.chat_step ?? r.step))
      .sort((a, b) => a.started.localeCompare(b.started))[0];
    const record = step === 'review' ? records.find(r => !r.reused_from && r.model === run.model && r.agent === run.agent &&
      r.at >= run.started && (!nextReview || r.at < nextReview.started)) : undefined;
    const findings = record?.findings ?? [];
    const failed = step === 'review' && events.find(e => failedGate(e) && ['review', 'security'].includes(String(e.data.gate)) &&
      e.t >= run.started && (!nextReview || e.t < nextReview.started));
    const fix = failed && runs.find(r => (r.chat_step ?? r.step) === 'code' && r.started >= failed.t);
    const passed = fix && events.some(e => e.t >= fix.started && e.type === 'gate-finished' && e.data.gate === failed.data.gate && e.data.status === 'passed');
    const outcomes = record ? findingOutcomes(records, task, events).filter(f => f.record_id === record.id) : [];
    return { size: task.size, step, agent: run.agent, model: run.model, category, guessed: source === 'guess', stuck,
      duration_ms: elapsed >= 0 ? elapsed : null, fallback: !!run.fallback, review_found: findings.length || Number(!!failed),
      review_fixed: record ? outcomes.filter(f => f.outcome === 'fixed').length : Number(!!passed),
      overruled: findings.length ? findings.filter(f => f.correction?.kind === 'wrong').length : null,
      effort: run.effort_requested ?? null, source: run.effort_source, started: run.started, total, fixes, accepted };
  });
}
type Sample = ReturnType<typeof taskSamples>[number];
function metrics(samples: Sample[]) {
  const tasks = samples.length;
  return { tasks, enough: tasks >= MIN_RUNS, accepted: tasks ? samples.filter(s => s.accepted).length / tasks : 0,
    fixes: tasks ? samples.reduce((sum, s) => sum + s.fixes, 0) / tasks : 0, median_tokens: median(samples.map(s => s.total)) };
}
type Metrics = ReturnType<typeof metrics>;
export async function contextTrialReports(store: ForemanStore, project: string, projectTasks?: Task[], usage?: Usage[]) {
  const state = await contextTrialState(store, project);
  const tasks = (projectTasks ?? await store.listTasks(project)).filter(task => task.context_trial && task.state === 'done');
  const runs = new Map<string, Usage[]>();
  if (tasks.length) {
    const ids = new Set(tasks.map(task => task.id));
    for (const run of usage ?? await store.readUsage({ project })) {
      if (!ids.has(run.task) || !run.ended || run.step === 'research' || run.step === 'chat' && (!run.chat_step || !run.budget_epoch)) continue;
      const own = runs.get(run.task) ?? [];
      if (!own.some(previous => previous.run === run.run && previous.started === run.started)) own.push(run);
      runs.set(run.task, own);
    }
  }
  const samples = (await Promise.all(tasks.map(async (task): Promise<ContextSample | null> => {
    const own = runs.get(task.id);
    if (!own?.some(run => ['plan', 'code'].includes(run.chat_step ?? run.step))) return null;
    const events = await store.readEvents(task.id);
    own.sort((a, b) => a.started.localeCompare(b.started) || a.run - b.run);
    let reads = 0, searches = 0, measured = true;
    for (const run of own) {
      const evidence = run.exploration;
      if (!evidence || evidence.edited === undefined) { measured = false; break; }
      reads += evidence.reads;
      searches += evidence.searches;
      if (evidence.edited || run.commits.length) break;
    }
    const assignment = { ...task.context_trial };
    // Older map holdouts could still receive the dedicated index.
    if (!state.map?.started || task.created < state.map.started) delete assignment.map;
    return { size: task.size, assignment, exploration: measured ? reads + searches : null,
      reads: measured ? reads : null, searches: measured ? searches : null,
      tokens: own.reduce((sum, run) => sum + tokens(run), 0),
      minutes: own.reduce((sum, run) => sum + (Date.parse(run.ended!) - Date.parse(run.started)) / 60000, 0),
      fixes: [...flaggedRuns(own, events)].filter(run => run.fix).length,
      stuck: Number(events.some(event => event.type === 'stuck' || event.data.to === 'stuck')),
    };
  }))).filter(sample => sample !== null);
  return contextLists.map(list => ({ list, phase: state[list]?.phase ?? 'trial', ...contextTrialReport(list, samples) }));
}

const worse = (trial: Metrics, normal: Metrics) => trial.accepted + MARGIN + Number.EPSILON < normal.accepted || trial.fixes > normal.fixes + MARGIN + Number.EPSILON;

export async function trialEvaluation(store: ForemanStore, project: Project) {
  const active = project.effort_trial!;
  if (active.id && active.arms) {
    const { bestOutcomes, outcomeGroup, ruleEffort } = await import('./model-choice.ts');
    const sides: [Sample[], Sample[]] = [[], []];
    const tasks = (await store.listTasks(project.id)).filter(t =>
      t.trial_arm?.trial === active.id && ['done', 'cancelled'].includes(t.state));
    for (const task of tasks) {
      const assignment = task.trial_arm!;
      const [runs, events, records] = await Promise.all([store.readRuns(task.id), store.readEvents(task.id), store.readReviews(task.id)]);
      const samples = taskSamples(task, runs, events, records);
      const sample = samples.find(s => s.step === active.step) ?? (active.step === 'plan' ? samples.find(s => s.step === 'research') : undefined);
      if (sample && !sample.fallback && sample.agent === assignment.rule.agent && sample.model === assignment.rule.model &&
        ruleEffort(sample) === assignment.rule.effort) sides[assignment.arm].push(sample);
    }
    const [normal, trial] = sides.map(metrics);
    const result = sides.every(samples => samples.length)
      ? bestOutcomes(sides.map((samples, index) => outcomeGroup(samples, active.arms![index]))) : null;
    const complete = normal.enough && trial.enough;
    // Before five per side, stop only for unanimous first-pass success against unanimous failure.
    const clear = Math.min(normal.tasks, trial.tasks) >= 3 && Math.abs(normal.accepted - trial.accepted) === 1;
    return { trial, normal, verdict: complete ? 'complete' : clear ? 'worse' : 'not-enough',
      reason: result?.reason || (complete ? 'The measured outcomes are indistinguishable.' : 'Waiting for finished tasks on both sides.') };
  }
  const tasks = (await store.listTasks(project.id)).filter(t => t.size === 'small' && ['done', 'cancelled'].includes(t.state));
  const samples = (await Promise.all(tasks.map(async t => {
    const sample = taskSamples(t, await store.readRuns(t.id), await store.readEvents(t.id)).find(s => s.step === active.step);
    return sample && (sample.source !== 'trial' || sample.started >= active.started && t.created >= active.started && sample.effort === active.effort) ? [sample] : [];
  }))).flat();
  const settings = await store.readSettings();
  const configured = modelRule(settings, project, active.step, 'small');
  const state = await providerState(store, settings);
  const coder = modelRule(settings, project, 'code', 'small');
  const coding = usableRule(settings, project, 'code', 'small', coder, state, Infinity);
  const candidate = active.step === 'review' ? reviewRule(configured, 'use' in coding ? coding.use : coder, state, await modelCatalog(store, false, true)) : configured;
  const routed = usableRule(settings, project, active.step, 'small', candidate, state, Infinity);
  const rule = 'use' in routed ? routed.use : configured;
  const comparable = samples.filter(s => s.agent === rule.agent && s.model === rule.model);
  const trial = metrics(comparable.filter(s => s.source === 'trial')), normal = metrics(comparable.filter(s => s.source !== 'trial'));
  return { trial, normal, verdict: !trial.enough || !normal.enough ? 'not-enough' : worse(trial, normal) ? 'worse' : 'ok' };
}

/**
 * Fixes are code runs following a recorded gate failure, consumed once per failure.
 * Owner-change/retry attempts last until ready/done/cancelled; owner changes and
 * fixes count as rework, retries alone do not imply that earlier code was wrong.
 * Counts overlap (a fix in a retried attempt can be both). Each token counts once.
 */
export async function usageInsights(store: ForemanStore, filters: { project?: string; days?: string | null; dashboard?: { from?: string; to?: string; previousFrom?: string; tz?: string } } = {}) {
  const days = filters.days == null || filters.days === '' ? 14 : Number(filters.days);
  if (!Number.isInteger(days) || days < 0 || days > 36500) throw new ForemanError('Choose a whole number of days from 0 to 36500. Use 0 for all time.');
  if (filters.project) await store.getProject(filters.project);
  const window = filters.dashboard ? usagePeriod(filters.dashboard) : undefined;
  const until = window?.to === undefined || window.to === Infinity ? Date.now() : window.to, localStart = new Date(until);
  localStart.setHours(0, 0, 0, 0); localStart.setDate(localStart.getDate() - days + 1);
  const since = window?.from ?? (days ? +localStart : -Infinity);
  const usage = await store.readUsage({ project: filters.project, ...(Number.isFinite(since) ? { from: new Date(since).toISOString() } : {}), to: new Date(until).toISOString() });
  const previousFrom = filters.dashboard?.previousFrom
    ? usagePeriod({ from: filters.dashboard.previousFrom }).from : since;
  const previousSince = Number.isFinite(since) && previousFrom < since ? previousFrom : since;
  const previous = Number.isFinite(previousSince) && previousSince < since
    ? await store.readUsage({ project: filters.project, from: new Date(previousSince).toISOString(), to: new Date(since - 1).toISOString() }) : [];
  const tasks = await store.listTasks(filters.project), projects = await store.listProjects();
  const byTask = new Map(tasks.map(t => [t.id, t])), names = new Map(projects.map(p => [p.id, p.name]));
  const total = usage.reduce((n, u) => n + tokens(u), 0), input = usage.reduce((n, u) => n + u.tokens.input, 0), cached = usage.reduce((n, u) => n + u.tokens.cached, 0);
  const breakdown = (key: (u: Usage) => string, labelFor: (key: string) => string = key => key, projectKeys = false) => {
    const groups = new Map<string, number>();
    for (const u of usage) groups.set(key(u), (groups.get(key(u)) ?? 0) + tokens(u));
    return [...groups].map(([key, new_tokens]) => ({ ...(projectKeys ? { project: key } : {}), label: labelFor(key), new_tokens, share: total ? new_tokens / total : 0 })).sort((a, b) => b.new_tokens - a.new_tokens || a.label.localeCompare(b.label));
  };
  const flags = new Map<Usage, { fix: boolean; retry: boolean; owner: boolean }>(), gates = new Map<string, number>();
  const usageByTask = new Map<string, Usage[]>();
  for (const u of usage) {
    const own = usageByTask.get(u.task) ?? [];
    own.push(u); usageByTask.set(u.task, own);
  }
  const ids = [...usageByTask.keys()].filter(id => byTask.has(id));
  const previousByTask = Map.groupBy(previous, run => run.task);
  const rework = new Set<Usage>();
  const allIds = [...new Set([...ids, ...previousByTask.keys()])].filter(id => byTask.has(id));
  const history = new Map(await Promise.all(allIds.map(async id => [id, { events: await store.readEvents(id), runs: await store.readRuns(id) }] as const)));
  const taskHistory = await Promise.all(tasks.map(async task => {
    const events = history.get(task.id)?.events ?? await store.readEvents(task.id);
    const records = await store.readReviews(task.id);
    const runs = records.length ? history.get(task.id)?.runs ?? await store.readRuns(task.id) : [];
    return { task, events, records, runs: usageByTask.get(task.id), reviews: reviewSamples(task, records, events, runs, since, until) };
  }));
  const recordsByTask = new Map(taskHistory.map(({ task, records }) => [task.id, records]));
  const evidence = new Map<string, Parameters<typeof reviewSuggestions>[2]>();
  for (const id of allIds) {
    const own = usageByTask.get(id) ?? [];
    const { events, runs } = history.get(id)!;

    // Include earlier runs so a failure consumed before the date window is not attributed twice.
    const starts = new Map(runs.map(r => [`${r.run}:${r.started}`, { ...r, selected: undefined as Usage | undefined }]));
    for (const u of [...previousByTask.get(id) ?? [], ...own]) starts.set(`${u.run}:${u.started}`, { ...u, selected: u });
    for (const { run, fix, owner, retry, gate, failure } of flaggedRuns([...starts.values()], events)) {
      if (!run.selected) continue;
      if (fix || owner) rework.add(run.selected);
      if (Date.parse(run.selected.started) < since) continue;
      flags.set(run.selected, { fix, owner, retry });
      if (!fix) continue;
      gates.set(gate!, (gates.get(gate!) ?? 0) + 1);
      const { id: taskId, title, project } = byTask.get(id)!;
      const group = evidence.get(project) ?? { total: 0, review: 0, findings: [] };
      evidence.set(project, group);
      group.total++;
      if (gate !== 'review') continue;
      group.review++;
      const record = recordsByTask.get(id)?.findLast(r => r.gate === gate && r.at <= failure!.t);
      const findings = record?.result === 'failed' ? record.findings.filter(f => !f.correction) : failure!.data.findings;
      if (Array.isArray(findings)) for (const finding of findings) {
        const text = typeof finding === 'string' ? finding : finding?.text;
        if (typeof text === 'string') group.findings.push({ task: { id: taskId, title }, text });
      }
    }
  }
  const reworkTokens = usage.reduce((n, u) => n + (flags.get(u)?.fix || flags.get(u)?.owner ? tokens(u) : 0), 0);
  const stepModels = new Map<string, { step: string; model: string; effort: string | null; receipts: Usage[] }>();
  for (const u of usage) {
    const step = u.step === 'chat' ? u.chat_step ?? u.step : u.step, model = `${u.agent} ${u.model || 'default'}`;
    const effort = u.effort_requested ?? null;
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
  const suggestions = (await Promise.all(projects.map(p => evidence.has(p.id) ? reviewSuggestions(store, p, evidence.get(p.id)!) : []))).flat();
  const groups = new Map<string, Sample[]>();
  for (const id of ids) {
    const { events, runs } = history.get(id)!;
    const task = byTask.get(id)!;
    if (!['done', 'cancelled'].includes(task.state)) continue;
    for (const sample of taskSamples(task, runs, events)) {
      const key = JSON.stringify([sample.size, sample.step, sample.agent, sample.model, sample.effort]);
      const group = groups.get(key) ?? [];
      group.push(sample); groups.set(key, group);
    }
  }
  const effort_outcomes = [...groups.values()].map(group => {
    const { size, step, agent, model, effort } = group[0];
    return { size, step, agent, model, effort, ...metrics(group) };
  });
  const fixKeys = new Set([...flags].filter(([, f]) => f.fix).map(([u]) => JSON.stringify([u.task, u.run, u.started])));
  const headlines = filters.dashboard ? await usageHeadlines(taskHistory, usage, previous,
    { since, until, previousSince, tz: filters.dashboard.tz }, rework, async id => history.get(id)?.runs ?? store.readRuns(id)) : undefined;
  return { headlines, project_test_minutes: projectTestMinutes(taskHistory, since, until), test_minutes: testMinutes(taskHistory, since, until), landing_minutes: landingMinutes(taskHistory, since, until), reviews: reviewReport(taskHistory.flatMap(t => t.reviews)), stuck: reworkReport(taskHistory, since, until, days, gates), ...(filters.project ? { project_map: await projectMapSummary(store, filters.project, since, until, fixKeys), context_trials: await contextTrialReports(store, filters.project) } : {}), totals: { runs: usage.length, new_tokens: total, cached_share: input ? cached / input : 0 },
    by_step_model, effort_outcomes, by_size: breakdown(u => byTask.get(u.task)?.size ?? 'helper'),
    by_step: breakdown(u => u.step), by_model: breakdown(u => `${u.agent} ${u.model || 'default'}`), by_project: breakdown(u => u.project, id => names.get(id) ?? id, Boolean(filters.dashboard)), tasks: taskTotals,
    rework: { push_retries: taskHistory.reduce((n, { events }) => n + events.filter(e => e.type === 'landing-retry' && Date.parse(e.t) >= since && Date.parse(e.t) <= until).length, 0), fix_rounds: [...flags.values()].filter(f => f.fix).length, new_tokens: reworkTokens, share: total ? reworkTokens / total : 0, first_pass_tokens: total - reworkTokens, first_pass_share: total ? (total - reworkTokens) / total : 0 }, suggestions };
}
