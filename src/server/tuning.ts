import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ForemanStore, ModelRule, Project, Settings } from '../core/index.ts';
import { ForemanError } from '../core/index.ts';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { modelRule as validRule, object } from '../core/validation.ts';
import { modelCatalog } from '../core/models.ts';
import type { ModelCatalog } from '../core/models.ts';
import { modelRule } from '../worker/config.ts';
import { oneShotRule } from '../worker/providers.ts';
import { lastJson } from '../worker/index.ts';
import { runAgent } from '../worker/runner.ts';
import { trialEvaluation, usageInsights } from './insights.ts';
import type { Suggestion, TuningChange } from './insights.ts';

interface Entry {
  id: string; key: string; when: string; title: string; why: string; by: 'you' | 'auto'; source: 'rules' | 'agent';
  trial?: Pick<NonNullable<Project['effort_trial']>, 'step' | 'effort'> & { action: 'started' | 'stopped' | 'kept' | 'reverted'; why: string };
  changes: { scope: 'small' | 'all'; step: TuningChange['step']; before: ModelRule | 'inherited'; after: ModelRule; was?: ModelRule }[]; undone?: string;
}
interface Journal { history: Entry[]; remembered: string[]; dismissed?: string[]; checked?: string }
const steps = ['plan', 'execute', 'review'] as const;
const field = (scope: string) => scope === 'small' ? 'model_rules_small' : 'model_rules';
const targetKey = (c: Pick<TuningChange, 'scope' | 'step' | 'to'>) => `rules-target:${c.scope}:${c.step}:${c.to.agent}:${c.to.model}`;
const equal = (a: ModelRule, b: ModelRule) => a.agent === b.agent && a.model === b.model;
const resolveRule = (s: Settings, p: Project, scope: string, step: TuningChange['step']) => modelRule(s, p, step === 'execute' ? 'code' : step, scope === 'small' ? 'small' : undefined);
const pathFor = (store: ForemanStore, id: string) => store.path('projects', id, 'tuning.json');
export async function tuningJournal(store: ForemanStore, id: string): Promise<Journal> {
  await store.getProject(id);
  return JSON.parse(await textFile(await pathFor(store, id), '{"history":[],"remembered":[]}'));
}
const saveJournal = async (store: ForemanStore, id: string, journal: Journal) => atomicWrite(await pathFor(store, id), JSON.stringify(journal, null, 2) + '\n');

/** Both files are atomic individually. Restore settings if history cannot be saved. */
async function saveChange(store: ForemanStore, before: Project, after: Project, journal: Journal) {
  await store.writeProject(after);
  try { await saveJournal(store, after.id, journal); }
  catch (error) { await store.writeProject(before); throw error; }
}

export async function tuningState(store: ForemanStore, id: string) {
  const project = await store.getProject(id), settings = await store.readSettings();
  const currentFor = (p: Project, scope: 'small' | 'all') => Object.fromEntries(steps.map(step => {
    const small = scope === 'small';
    const source = small ? p.model_rules_small?.[step] || p.model_rules?.[step] : p.model_rules?.[step];
    return [step, { ...resolveRule(settings, p, scope, step), source: p.id && source ? 'project' : 'global',
      scope: small && (p.model_rules_small?.[step] || !p.model_rules?.[step] && settings.model_rules_small?.[step]) ? 'small' : 'all' }];
  }));
  return { trial: project.effort_trial ? { ...project.effort_trial, evaluation: await trialEvaluation(store, project) } : null,
    auto: project.auto_tune === true, current: { general: currentFor(project, 'all'), small: currentFor(project, 'small') },
    overrides: { general: project.model_rules ?? {}, small: project.model_rules_small ?? {} },
    global: { general: currentFor({} as Project, 'all'), small: currentFor({} as Project, 'small') },
    suggestions: (await usageInsights(store, { project: id })).suggestions, history: (await tuningJournal(store, id)).history };
}

function checkedChanges(input: unknown, catalog: ModelCatalog): TuningChange[] {
  if (!Array.isArray(input) || !input.length || input.length > 6) throw new ForemanError('Choose at least one model change.');
  const seen = new Set<string>();
  return input.map(c => {
    if (!object(c) || !['small', 'all'].includes(c.scope) || !steps.includes(c.step) || !validRule(c.from) || !validRule(c.to, catalog) || seen.has(`${c.scope}:${c.step}`)) throw new ForemanError('Choose valid, distinct model changes from the available models.');
    seen.add(`${c.scope}:${c.step}`);
    return { scope: c.scope, step: c.step, from: { ...c.from }, to: { ...c.to } };
  });
}
function reviewerChangesValid(settings: Settings, before: Project, after: Project) {
  return ['all', 'small'].every(scope => {
    const coder = resolveRule(settings, after, scope, 'execute'), reviewer = resolveRule(settings, after, scope, 'review');
    const reviewChanged = !equal(resolveRule(settings, before, scope, 'review'), reviewer);
    const coderChanged = resolveRule(settings, before, scope, 'execute').agent !== coder.agent;
    return !reviewChanged && !coderChanged || coder.agent !== reviewer.agent;
  });
}

async function ruleSuggestion(store: ForemanStore, id: string, key: unknown) {
  if (typeof key !== 'string') return undefined;
  const period = key.match(/^lighter-small-v1:(\d+):[a-f0-9]{24}$/)?.[1];
  if (period === undefined) return undefined;
  return (await usageInsights(store, { project: id, days: period })).suggestions.find(s => s.apply?.key === key);
}

export async function dismissTuning(store: ForemanStore, id: string, input: any) {
  await store.getProject(id);
  return withLock(store.root + '/tuning-' + id, async () => {
    const suggestion = await ruleSuggestion(store, id, input?.key);
    if (!suggestion?.apply) throw new ForemanError('This recommendation no longer applies. Refresh the page.', 409);
    const journal = await tuningJournal(store, id);
    const keys = [suggestion.apply.key, ...suggestion.apply.changes.map(targetKey)];
    journal.dismissed ??= [];
    for (const key of keys) {
      if (!journal.remembered.includes(key)) journal.remembered.push(key);
      if (!journal.dismissed.includes(key)) journal.dismissed.push(key);
    }
    await saveJournal(store, id, journal);
    return tuningState(store, id);
  });
}

export async function applyTuning(store: ForemanStore, id: string, input: any, by: 'you' | 'auto' = 'you') {
  await store.getProject(id);
  return withLock(store.root + '/project-input', () => withLock(store.root + '/tuning-' + id, async () => {
    const journal = await tuningJournal(store, id), project = await store.getProject(id), settings = await store.readSettings();
    const suggestion = await ruleSuggestion(store, id, input?.key);
    if (input?.key !== undefined && !suggestion?.apply) throw new ForemanError('This recommendation no longer applies. Refresh the page.', 409);
    if (by === 'auto' && (!project.auto_tune || !suggestion?.apply || journal.remembered.includes(suggestion.apply.key))) return null;
    let proposed = suggestion?.apply?.changes ?? input?.changes;
    if (by === 'auto') {
      proposed = proposed.filter((c: TuningChange) => !journal.remembered.includes(targetKey(c)));
      if (!proposed.length) return null;
    }
    const changes = checkedChanges(proposed, await modelCatalog(store));
    const key = suggestion?.apply?.key ?? `agent:${JSON.stringify(changes.map(c => [c.scope, c.step, c.to]))}`;
    const before = structuredClone(project);
    const entry: Entry = { id: randomUUID(), key, when: new Date().toISOString(), title: suggestion?.title ?? 'Agent settings review', why: suggestion?.why ?? 'Applied an agent proposal.', by, source: suggestion ? 'rules' : 'agent', changes: [] };
    for (const c of changes) {
      if (!equal(resolveRule(settings, before, c.scope, c.step), c.from)) throw new ForemanError('These settings changed since the recommendation. Refresh and try again.', 409);
      if (equal(c.from, c.to)) throw new ForemanError('That model is already selected.', 409);
      const rules = project[field(c.scope)] ??= {};
      entry.changes.push({ scope: c.scope, step: c.step, before: rules[c.step] ?? 'inherited', after: c.to, was: c.from });
      rules[c.step] = c.to;
    }
    if (!reviewerChangesValid(settings, before, project)) throw new ForemanError('Choose a different agent for review from the coding agent.');
    journal.history.push(entry);
    for (const remembered of [key, ...changes.map(targetKey)]) if (!journal.remembered.includes(remembered)) journal.remembered.push(remembered);
    await saveChange(store, before, project, journal);
    return { ...await tuningState(store, id), applied: entry };
  }));
}

export async function undoTuning(store: ForemanStore, id: string, input: any) {
  await store.getProject(id);
  return withLock(store.root + '/project-input', () => withLock(store.root + '/tuning-' + id, async () => {
    const project = await store.getProject(id), journal = await tuningJournal(store, id);
    const before = structuredClone(project);
    const entry = journal.history.find(h => h.id === input?.id);
    if (!entry || entry.trial || entry.undone) throw new ForemanError('That change is missing or has already been undone.', 409);
    for (const c of entry.changes) {
      const rules = project[field(c.scope)] ??= {};
      if (!rules[c.step] || !equal(rules[c.step]!, c.after)) throw new ForemanError('This model was changed again. Choose its setting directly instead.', 409);
      if (c.before === 'inherited') delete rules[c.step]; else rules[c.step] = c.before;
    }
    entry.undone = new Date().toISOString();
    for (const key of [entry.key, ...entry.changes.map(c => targetKey({ ...c, to: c.after }))]) if (!journal.remembered.includes(key)) journal.remembered.push(key);
    await saveChange(store, before, project, journal);
    return tuningState(store, id);
  }));
}

export async function changeTrial(store: ForemanStore, id: string, input: any, automatic = false) {
  await withLock(store.root + '/project-input', () => withLock(store.root + '/tuning-' + id, async () => {
    const project = await store.getProject(id), before = structuredClone(project);
    const journal = await tuningJournal(store, id), when = new Date().toISOString();
    let trial = project.effort_trial, action: NonNullable<Entry['trial']>['action'], why: string;
    if (input?.action === 'start') {
      if (trial) throw new ForemanError('Stop the current trial before starting another.', 409);
      if (!['plan', 'code', 'review'].includes(input.step) || !['low', 'medium', 'high'].includes(input.effort)) throw new ForemanError('Choose a trial step and effort.');
      trial = project.effort_trial = { step: input.step, effort: input.effort, started: when };
      action = 'started'; why = 'New small tasks use this effort for the selected step.';
    } else {
      if (!trial) {
        if (automatic) return;
        throw new ForemanError('There is no active trial. Refresh Project settings.', 409);
      }
      if (automatic || input?.action === 'keep') {
        const evaluation = await trialEvaluation(store, project);
        if (automatic) {
          if (evaluation.verdict !== 'worse') return;
          const describe = (m: typeof evaluation.trial) => `${m.tasks} tasks, ${Math.round(m.accepted * 100)}% accepted and ${m.fixes.toFixed(2)} fix rounds per task`;
          action = 'reverted'; why = `Trial had ${describe(evaluation.trial)}. Normal had ${describe(evaluation.normal)}.`;
        } else {
          if (evaluation.verdict !== 'ok') throw new ForemanError('Keeping this effort requires five finished tasks on each side and comparable quality.', 409);
          const name = trial.step === 'code' ? 'execute' : trial.step;
          const rule = modelRule(await store.readSettings(), project, trial.step, 'small');
          (project.model_rules_small ??= {})[name] = { ...rule, effort: trial.effort };
          action = 'kept'; why = 'This is now the project setting for small tasks.';
        }
      } else if (input?.action === 'stop') {
        action = 'stopped'; why = 'Small tasks use the normal setting again.';
      } else throw new ForemanError('Choose Start, Stop or Keep for this trial.');
      delete project.effort_trial;
    }
    journal.history.push({ id: randomUUID(), key: 'effort-trial', when, title: `Small-task ${trial.step} trial at ${trial.effort} effort ${action}.`,
      why, by: automatic ? 'auto' : 'you', source: 'rules', changes: [], trial: { step: trial.step, effort: trial.effort, action, why } });
    await saveChange(store, before, project, journal);
  }));
}

export async function setTuningAuto(store: ForemanStore, id: string, input: any) {
  if (typeof input?.auto !== 'boolean') throw new ForemanError('Choose whether to apply recommendations automatically.');
  return withLock(store.root + '/project-input', async () => {
    const project = await store.getProject(id); project.auto_tune = input.auto; await store.writeProject(project);
    return tuningState(store, id);
  });
}

/** Agent JSON is untrusted: validate each proposal independently and preserve coder/reviewer separation. */
export function reviewProposals(value: any, project: Project, settings: Settings, catalog: ModelCatalog): Suggestion[] {
  if (!Array.isArray(value?.proposals)) return [];
  return value.proposals.slice(0, 12).flatMap((p: any) => {
    if (!object(p) || !['small', 'all'].includes(p.scope) || !steps.includes(p.step) || !validRule(p, catalog) || typeof p.why !== 'string' || !p.why.trim()) return [];
    const change: TuningChange = { scope: p.scope, step: p.step, from: resolveRule(settings, project, p.scope, p.step), to: { agent: p.agent, model: p.model } };
    if (equal(change.from, change.to)) return [];
    const candidate = structuredClone(project); (candidate[field(p.scope)] ??= {})[p.step] = change.to;
    if (!reviewerChangesValid(settings, project, candidate)) return [];
    return [{ title: 'Agent recommendation', why: p.why.slice(0, 4000), project: project.id, project_name: project.name, action: { href: `/p/${encodeURIComponent(project.id)}/settings` },
      apply: { project: project.id, key: `agent:${p.scope}:${p.step}:${p.agent}:${p.model}`, changes: [change] } }];
  });
}

export async function reviewTuning(store: ForemanStore, id: string, agentTurn = runAgent) {
  const project = await store.getProject(id), settings = await store.readSettings(), available = await modelCatalog(store);
  const insights = await usageInsights(store, { project: id }), state = await tuningState(store, id);
  const compact = { totals: insights.totals, by_step: insights.by_step, by_model: insights.by_model, by_size: insights.by_size, rework: insights.rework, fix_rounds: insights.rework.fix_rounds };
  const prompt = `Review this project's model settings READ ONLY. Never edit files, run writing commands, or read credentials. Suggest only concrete model changes justified by the last 14 days of usage. Review must use a different agent from coding. Your proposals are advice for the owner and are never applied automatically.\nReturn STRICT JSON only: {"proposals":[{"scope":"small|all","step":"plan|execute|review","agent":"claude|codex","model":"available model id","why":"plain explanation"}],"notes":"plain explanation"}.\nAvailable models and descriptions:\n${JSON.stringify(available)}\nResolved settings:\n${JSON.stringify(state.current)}\nUsage for the last 14 days:\n${JSON.stringify(compact)}`;
  const rule = await oneShotRule(store, settings, project, 'plan');
  const dir = await mkdtemp(join(tmpdir(), 'foreman-tuning-')), started = new Date().toISOString();
  try {
    const { parser, exit } = await agentTurn({ ...rule, readonly: true, executable: settings.worker?.executables?.[rule.agent], cwd: resolve(project.repo, project.subdir), prompt, transcript: join(dir, 'transcript.jsonl'), signal: AbortSignal.timeout(240000), onEvent: () => {} });
    await store.appendUsage({ run: 1, agent: rule.agent, model: rule.model, step: 'chat', started, ended: new Date().toISOString(), exit, tokens: { ...parser.tokens }, commits: [], session_id: parser.sessionId, project: id, task: `tuning:${id}` });
    if (exit !== 0 || !parser.final.trim()) throw new ForemanError('The agent could not review these settings. Try again.', 502);
    const value = lastJson(parser.final); if (!value) throw new ForemanError('The agent did not return valid JSON. Try again.', 502);
    return { proposals: reviewProposals(value, project, settings, available), notes: typeof value?.notes === 'string' ? value.notes.slice(0, 8000) : '' };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export function tuningLines(name: string, entry: Entry) {
  if (entry.trial) return [`${name}: ${entry.title} ${entry.why}`];
  return entry.changes.map(c => `${name}: ${{ plan: 'planning', execute: 'coding', review: 'review' }[c.step]}${c.scope === 'small' ? ' on small tasks' : ''} now uses ${c.after.model || c.after.agent + "'s default"}${c.was || c.before !== 'inherited' ? ` (was ${(c.was ?? c.before as ModelRule).model || (c.was ?? c.before as ModelRule).agent + "'s default"})` : ''}. Undo in Project settings.`);
}

export class AutoTuning {
  store: ForemanStore;
  #timer?: ReturnType<typeof setInterval>;
  #busy = false;
  constructor(store: ForemanStore) { this.store = store; }
  start() { if (this.#timer) return; this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 60000); this.#timer.unref(); void this.tick().catch(() => {}); }
  stop() { clearInterval(this.#timer); this.#timer = undefined; }
  async tick(now = new Date()) {
    if (this.#busy) return; this.#busy = true;
    try {
      for (const p of (await this.store.listProjects()).filter(p => p.auto_tune || p.effort_trial)) {
        const shouldCheck = await withLock(this.store.root + '/tuning-' + p.id, async () => {
          const journal = await tuningJournal(this.store, p.id);
          if (journal.checked && now.getTime() - Date.parse(journal.checked) < 3600000) return false;
          journal.checked = now.toISOString(); await saveJournal(this.store, p.id, journal); return true;
        });
        if (!shouldCheck) continue;
        if (p.effort_trial) await changeTrial(this.store, p.id, {}, true);
        if (!p.auto_tune) continue;
        for (const s of (await usageInsights(this.store, { project: p.id })).suggestions) {
          if (s.apply) await applyTuning(this.store, p.id, { key: s.apply.key }, 'auto');
        }
      }
    } finally { this.#busy = false; }
  }
}
