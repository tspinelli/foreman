import { reviewerUpholdShares } from './reviews.ts';
import { randomUUID } from 'node:crypto';
import type { ForemanStore, ModelRule, Project, Settings } from '../core/index.ts';
import { enabledNote } from '../core/context.ts';
import { ForemanError, mapOn } from '../core/index.ts';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { modelRule as validRule, object, supportedRule } from '../core/validation.ts';
import { modelCatalog } from '../core/models.ts';
import type { ModelCatalog } from '../core/models.ts';
import { modelRule } from '../worker/config.ts';
import { advanceContextTrial, startMapTrial } from '../core/context-trials.ts';
import { contextTrialReports } from './insights.ts';
import { modelChoices, sameRule as equal } from './model-choice.ts';
import { TASK_CATEGORIES, type Category } from '../core/task-kinds.ts';
import type { TuningChange } from './insights.ts';

interface Entry {
  id: string; key: string; when: string; title: string; why: string; by: 'you' | 'auto'; source: 'rules' | 'agent';
  trial?: NonNullable<Project['effort_trial']> & { action: 'started' | 'stopped' | 'kept' | 'reverted'; why: string };
  changes: { scope: 'small' | 'all'; category?: Category; step: TuningChange['step']; before: ModelRule | 'inherited'; after: ModelRule; was?: ModelRule; why?: string }[]; undone?: string;
}
interface Journal { history: Entry[]; remembered: string[]; dismissed?: string[] }
const steps = ['plan', 'execute', 'review'] as const;
const field = (scope: string) => scope === 'small' ? 'model_rules_small' : 'model_rules';
const kindTarget = (category: Category, step: TuningChange['step'], to: ModelRule) => JSON.stringify([category, step, to.agent, to.model, to.effort]);
const targetKey = (c: Pick<TuningChange, 'scope' | 'step' | 'to'>) => `rules-target:${c.scope}:${c.step}:${c.to.agent}:${c.to.model}`;
const resolveRule = (s: Settings, p: Project, scope: string, step: TuningChange['step']) => modelRule(s, p, step === 'execute' ? 'code' : step, scope === 'small' ? 'small' : undefined);
const pathFor = (store: ForemanStore, id?: string) => id ? store.path('projects', id, 'tuning.json') : store.path('tuning.json');
export async function tuningJournal(store: ForemanStore, id?: string): Promise<Journal> {
  if (id) await store.getProject(id);
  const { history, remembered, dismissed } = JSON.parse(await textFile(await pathFor(store, id), '{"history":[],"remembered":[]}'));
  return { history, remembered, dismissed };
}
const saveJournal = async (store: ForemanStore, id: string | undefined, journal: Journal) => atomicWrite(await pathFor(store, id), JSON.stringify(journal, null, 2) + '\n');

const isUnchanged = (change: Entry['changes'][number]) => change.before !== 'inherited' && equal(change.before, change.after);

function displayHistory(history: Entry[]) {
  const repeats = new Map<string, Entry & { repeatCount: number }>();
  const visible: (Entry & { repeatCount?: number })[] = [];
  for (const entry of [...history].reverse()) {
    const changes = entry.changes.filter(change => !isUnchanged(change));
    if (changes.length || !entry.changes.length) {
      visible.push({ ...entry, changes });
      continue;
    }
    const signature = JSON.stringify([entry.by, entry.source, entry.undone, entry.changes.map(c => [
      c.scope, c.category, c.step, c.after.agent, c.after.model, c.after.effort,
      c.was?.agent, c.was?.model, c.was?.effort,
    ])]);
    const duplicate = repeats.get(signature);
    if (duplicate) duplicate.repeatCount++;
    else {
      const item = { ...entry, repeatCount: 1 };
      repeats.set(signature, item);
      visible.push(item);
    }
  }
  return visible.reverse();
}

/** Both files are atomic individually. Restore settings if history cannot be saved. */
async function saveChange(store: ForemanStore, before: Project, after: Project, journal: Journal) {
  await store.writeProject(after);
  try { await saveJournal(store, after.id, journal); }
  catch (error) { await store.writeProject(before); throw error; }
}

export async function tuningState(store: ForemanStore, id?: string) {
  const journal = await tuningJournal(store, id);
  const rows = (await modelChoices(store, id)).map(row => row.key && journal.dismissed?.includes(row.key)
    ? { ...row, key: null, recommended: null, reason: 'Recommendation dismissed.' } : row);
  const project = id ? await store.getProject(id) : {} as Project, settings = await store.readSettings();
  const currentFor = (p: Project, scope: 'small' | 'all') => Object.fromEntries(steps.map(step => {
    const small = scope === 'small';
    const source = small ? p.model_rules_small?.[step] || p.model_rules?.[step] : p.model_rules?.[step];
    return [step, { ...resolveRule(settings, p, scope, step), source: p.id && source ? 'project' : 'global',
      scope: small && (p.model_rules_small?.[step] || !p.model_rules?.[step] && settings.model_rules_small?.[step]) ? 'small' : 'all' }];
  }));
  const catalog = await modelCatalog(store, false, true);
  for (const agent of ['codex', 'claude'] as const) catalog[agent] = catalog[agent].filter(model => model.id);
  return { rows, catalog, reviewer_uphold: reviewerUpholdShares(await store.listTasks(id)),
    current: { general: currentFor(project, 'all'), small: currentFor(project, 'small') },
    overrides: { general: project.model_rules ?? {}, small: project.model_rules_small ?? {} },
    global: { general: currentFor({} as Project, 'all'), small: currentFor({} as Project, 'small') },
    suggestions: [], history: displayHistory(journal.history) };
}

function checkedChanges(input: unknown, catalog: ModelCatalog): TuningChange[] {
  if (!Array.isArray(input) || !input.length || input.length > 6) throw new ForemanError('Choose at least one model change.');
  const seen = new Set<string>();
  return input.map(c => {
    if (!object(c) || !['small', 'all'].includes(c.scope) || !steps.includes(c.step) || !validRule(c.from) || !supportedRule(c.to, catalog) || seen.has(`${c.scope}:${c.step}`)) throw new ForemanError('Choose valid, distinct model changes from the available models.');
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

const lockScope = (store: ForemanStore, id: string | undefined) => id ? store.root + '/project-input' : store.root + '/public-settings';
const journalLock = (store: ForemanStore, id: string | undefined) => id ? store.root + '/tuning-' + id : store.root + '/global-tuning';
const readScope = (store: ForemanStore, id: string | undefined) => id ? store.getProject(id) : store.readSettings();
const alreadyInPlace = 'That setting is already in place.';

function appliedProposal(history: Entry[], key: string) {
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.undone) continue;
    const keys = entry.key.split(',');
    if (keys.length !== entry.changes.length) continue;
    const match = entry.changes[keys.indexOf(key)];
    if (match?.category) return match;
  }
}

async function saveScope(store: ForemanStore, id: string | undefined, before: Project | Settings, after: Project | Settings, journal: Journal) {
  const write = (value: Project | Settings) => id ? store.writeProject(value as Project) : store.writeTuningSettings({ model_rules_by_category: value.model_rules_by_category });
  await write(after);
  try { await saveJournal(store, id, journal); } catch (e) { await write(before); throw e; }
}

async function applyCategory(store: ForemanStore, id: string | undefined, input: any) {
  return withLock(lockScope(store, id), () => withLock(journalLock(store, id), async () => {
    const scope = await readScope(store, id), before = structuredClone(scope);
    const journal = await tuningJournal(store, id), rows = await modelChoices(store, id), catalog = await modelCatalog(store, false, true);
    const keys = input?.keys ?? [input?.key];
    if (!Array.isArray(keys) || !keys.length || keys.length > rows.length || new Set(keys).size !== keys.length) throw new ForemanError('Choose distinct recommendations.');
    const entry: Entry = { id: randomUUID(), key: '', when: new Date().toISOString(), title: 'Task-kind model settings', why: '', by: 'you', source: 'rules', changes: [] };
    // Keep each saved proposal key in the same position as its change so stale batches can be matched.
    const appliedKeys: string[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const outcome = key ? rows.find(row => row.key === key) : undefined;
      const prior = key && !outcome ? appliedProposal(journal.history, key) : undefined;
      const choice = prior ?? input;
      const row = outcome ?? rows.find(row => row.category === choice?.category && row.step === choice?.step);
      if (!row || key && (!outcome && !prior || journal.dismissed?.includes(key))) throw new ForemanError('This recommendation changed. Refresh the page.', 409);
      const to = outcome?.recommended ?? prior?.after ?? choice?.to, from = outcome?.current ?? choice?.from;
      const target = row.category + ':' + row.step;
      if (seen.has(target)) throw new ForemanError('Choose one recommendation per task kind and step.');
      seen.add(target);
      const stored = before.model_rules_by_category?.[row.category]?.[row.step];
      if (stored && validRule(to) && equal(stored, to)) continue;
      if (!supportedRule(to, catalog)) throw new ForemanError('Choose a supported model and effort.');
      if (prior || !validRule(from) || !equal(row.current, from) || equal(row.current, to) && equal(row.smallCurrent, to)) {
        throw new ForemanError('These settings changed. Refresh the page.', 409);
      }
      const rules = ((scope.model_rules_by_category ??= {})[row.category] ??= {});
      const why = outcome?.reason ?? 'Owner selection.';
      entry.changes.push({ why, scope: 'all', category: row.category, step: row.step, before: stored ?? 'inherited', after: to, was: row.current });
      appliedKeys.push(key ?? '');
      rules[row.step] = to;
      const remembered = kindTarget(row.category, row.step, to);
      if (!journal.remembered.includes(remembered)) journal.remembered.push(remembered);
    }
    if (!entry.changes.length) return { ...await tuningState(store, id), message: alreadyInPlace };
    entry.key = appliedKeys.join(',');
    entry.why = [...new Set(entry.changes.map(change => change.why))].join(' ');
    const settings = id ? await store.readSettings() : scope as Settings;
    const project = id ? scope as Project : {} as Project;
    for (const c of entry.changes.filter(c => c.step !== 'plan')) {
      for (const size of [undefined, 'small'] as const) {
        if (modelRule(settings, project, 'code', size, c.category).agent === modelRule(settings, project, 'review', size, c.category).agent) throw new ForemanError('Choose a different agent for review from the coding agent.');
      }
    }
    journal.history.push(entry);
    for (const key of appliedKeys) if (key && !journal.remembered.includes(key)) journal.remembered.push(key);
    await saveScope(store, id, before, scope, journal);
    return { ...await tuningState(store, id), applied: entry,
      ...(entry.changes.length < keys.length && { message: 'Saved the changes. Settings already in place were skipped.' }) };
  }));
}

export async function dismissTuning(store: ForemanStore, id: string | undefined, input: any) {
  return withLock(journalLock(store, id), async () => {
    const journal = await tuningJournal(store, id);
    const candidate = typeof input?.key === 'string' && (await modelChoices(store, id)).find(row => row.key === input.key);
    if (!candidate) throw new ForemanError('This recommendation changed. Refresh the page.', 409);
    const to = candidate.recommended;
    if (to) {
      const target = kindTarget(candidate.category, candidate.step, to);
      if (!journal.remembered.includes(target)) journal.remembered.push(target);
    }
    for (const list of [journal.remembered, journal.dismissed ??= []]) if (!list.includes(input.key)) list.push(input.key);
    await saveJournal(store, id, journal);
    return tuningState(store, id);
  });
}

export async function applyTuning(store: ForemanStore, id: string | undefined, input: any) {
  if (!id || input?.category || input?.keys || /^outcome-v1/.test(input?.key)) return applyCategory(store, id, input);
  await store.getProject(id);
  return withLock(store.root + '/project-input', () => withLock(store.root + '/tuning-' + id, async () => {
    const journal = await tuningJournal(store, id), project = await store.getProject(id), settings = await store.readSettings();
    if (input?.key !== undefined) throw new ForemanError('This recommendation no longer applies. Refresh the page.', 409);
    const proposed = input?.changes;
    const changes = checkedChanges(proposed, await modelCatalog(store, false, true));
    const key = `owner:${JSON.stringify(changes.map(c => [c.scope, c.step, c.to]))}`;
    const before = structuredClone(project);
    const entry: Entry = { id: randomUUID(), key, when: new Date().toISOString(), title: 'Project model settings', why: 'Owner selection.', by: 'you', source: 'rules', changes: [] };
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

export async function undoTuning(store: ForemanStore, id: string | undefined, input: any) {
  return withLock(lockScope(store, id), () => withLock(journalLock(store, id), async () => {
    const project = await readScope(store, id), journal = await tuningJournal(store, id);
    const before = structuredClone(project);
    const entry = journal.history.find(h => h.id === input?.id);
    const changes = entry?.changes.filter(change => !isUnchanged(change));
    if (!entry || entry.trial || entry.undone || !changes?.length) throw new ForemanError('There is no change to undo for this entry.', 409);
    for (const c of changes) {
      const rules = c.category ? project.model_rules_by_category?.[c.category] : (project as Project)[field(c.scope)];
      if (!rules || !rules[c.step] || !equal(rules[c.step]!, c.after)) throw new ForemanError('This model was changed again. Choose its setting directly instead.', 409);
      if (c.before === 'inherited') delete rules[c.step]; else rules[c.step] = c.before;
    }
    entry.undone = new Date().toISOString();
    for (const key of [entry.key, ...entry.changes.map(c => c.category ? kindTarget(c.category, c.step, c.after) : targetKey({ ...c, to: c.after }))]) if (!journal.remembered.includes(key)) journal.remembered.push(key);
    await saveScope(store, id, before, project, journal);
    return tuningState(store, id);
  }));
}

export function tuningLines(name: string, entry: Entry) {
  if (entry.trial) return [`${name}: ${entry.title} ${entry.why}`];
  return entry.changes.map(c => `${name}: ${{ plan: 'planning', execute: 'coding', review: 'review' }[c.step]}${c.category ? ' for ' + TASK_CATEGORIES[c.category] : c.scope === 'small' ? ' on small tasks' : ''} now uses ${c.after.model || c.after.agent + "'s default"}${c.was || c.before !== 'inherited' ? ` (was ${(c.was ?? c.before as ModelRule).model || (c.was ?? c.before as ModelRule).agent + "'s default"})` : ''}. Undo in Project settings.`);
}

export class ContextTrials {
  store: ForemanStore;
  #timer?: ReturnType<typeof setInterval>;
  #busy = false;
  #contextChecked?: number;
  constructor(store: ForemanStore) { this.store = store; }
  start() { if (this.#timer) return; this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 60000); this.#timer.unref(); void this.tick().catch(() => {}); }
  stop() { clearInterval(this.#timer); this.#timer = undefined; }
  async tick(now = new Date()) {
    if (this.#busy) return; this.#busy = true;
    try {
      const projects = await this.store.listProjects();
      if (this.#contextChecked === undefined || now.getTime() - this.#contextChecked >= 3600000) {
        for (const project of projects) {
          try {
            if (mapOn(project) && (await this.store.listNotes(project.id, false)).some(note => note.file.startsWith('map/') && enabledNote(project, note))) {
              await startMapTrial(this.store, project.id, now.toISOString());
            }
            for (const report of await contextTrialReports(this.store, project.id)) await advanceContextTrial(this.store, project.id, report.list, report);
          } catch (error) { this.store.changes.emit('warning', String(error)); }
        }
        this.#contextChecked = now.getTime();
      }
    } finally { this.#busy = false; }
  }
}
