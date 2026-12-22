import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, withLock } from '../core/files.ts';
import { storedModelRules } from '../core/model-table-load.ts';
import { isCategory } from '../core/task-kinds.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type ModelRule, type ModelRules, type Project, type Settings } from '../core/types.ts';
import { oneShotRule } from '../worker/providers.ts';
import { runAgent } from '../worker/runner.ts';

type Agent = ModelRule['agent'];
type Model = { id: string; name: string };
type Event = { agent: Agent; model: Model };
type Field = 'model_rules' | 'model_rules_small' | 'model_rules_by_category';
type Rule = { project?: string; field: Field; category?: string; step: string; from: ModelRule };
type Change = Rule & { to: ModelRule; why: string };
type Card = Event & { id: string; purpose?: string; comparison?: string; recommendation: string; changes: Change[]; sources: string[]; failed?: boolean; closed?: boolean; obsolete?: boolean; until?: number; failures?: number; retryAt?: number };
const insufficient = 'Foreman could not verify a recommendation. Review your model settings before changing rules.';
const fields: Field[] = ['model_rules', 'model_rules_small', 'model_rules_by_category'];

export function configuredRules(settings: Pick<Settings, Field> | undefined, projects: Project[]): Rule[] {
  return ([[undefined, settings], ...projects.map(project => [project.id, project] as const)] as const).flatMap(([project, source]) =>
    fields.flatMap(field => {
      const value = source?.[field];
      if (!value) return [];
      const groups = field === 'model_rules_by_category'
        ? Object.entries<ModelRules | undefined>(source.model_rules_by_category ?? {}).filter(([category]) => isCategory(category))
        : [[undefined, field === 'model_rules' ? storedModelRules(source.model_rules) : source.model_rules_small]] as const;
      return groups.flatMap(([category, rules]) => Object.entries<ModelRule | undefined>(rules ?? {}).flatMap(([step, rule]) => {
        if (!rule?.agent || !rule.model || !(['plan', 'execute', 'review'].includes(step) || step === 'research' && !category)) return [];
        const { agent, model } = rule;
        return [{ project, field, category, step, from: { agent, model } }];
      }));
    }));
}

export function catalogEvents(agent: Agent, current: Model[], known: Model[] | undefined): Event[] {
  return known ? current.filter(model => !known.some(old => old.id === model.id)).map(model => ({ agent, model })) : [];
}

const failed = { recommendation: 'Could not get a recommendation.', changes: [] as Change[], sources: [] as string[], failed: true };

export function parseModelResearch(output: string, event: Event, rules: Rule[], catalogs: Partial<Record<Agent, Model[]>>) {
  const answer = JSON.parse(output.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''));
  const sources = Array.isArray(answer.sources) ? answer.sources.filter((url: unknown) =>
    typeof url === 'string' && URL.canParse(url) && new URL(url).protocol === 'https:').slice(0, 12) : [];
  if (answer.decision === 'insufficient') return { recommendation: insufficient, changes: [] as Change[], sources };
  if (!sources.length) throw new Error('Model research has no sources.');
  const sections = [answer.purpose, answer.benchmarks, answer.planLimits, answer.recommendation];
  if (sections.some(value => typeof value !== 'string' || !value.trim())) throw new Error('Incomplete model research.');
  if (!Array.isArray(answer.changes) ||
      (answer.decision !== 'change' && answer.decision !== 'keep') ||
      (answer.decision === 'change') !== (answer.changes.length > 0))
    throw new Error('Inconsistent model recommendation.');
  const changes: Change[] = [];
  const seen = new Set<number>();
  for (const item of answer.changes) {
    const previous = Number.isInteger(item?.index) && rules[item.index];
    const agent: unknown = item?.agent;
    if (agent !== 'codex' && agent !== 'claude') throw new Error('Invalid replacement provider.');
    const model = catalogs[agent]?.find(model => model.id === item.model);
    if (!previous || !model || typeof item.why !== 'string' || !item.why.trim())
      throw new Error('Invalid model rule change.');
    const to = { agent, model: model.id } as const;
    if (seen.has(item.index) || agent !== event.agent || model.id !== event.model.id ||
        previous.from.agent === agent && previous.from.model === model.id)
      throw new Error('Invalid model rule change.');
    seen.add(item.index);
    changes.push({ ...previous, to, why: item.why.slice(0, 500) });
  }
  const [purpose, benchmarks, limits, recommendation] = sections.map(value => value.trim().slice(0, 1000));
  return { purpose, comparison: [benchmarks, limits].join(' '), recommendation, changes, sources };
}

export class ModelRecommendations {
  private active = false;
  private running?: string;
  private store: ForemanStore;
  private enabled: boolean;
  private changed: () => void;
  private canRun: () => boolean;
  constructor(store: ForemanStore, enabled: boolean, changed: () => void, canRun = () => true) {
    this.store = store;
    this.enabled = enabled;
    this.changed = changed;
    this.canRun = canRun;
  }
  private async path() { return this.store.path('model-recommendations.json'); }
  private async read(): Promise<Card[]> {
    return readFile(await this.path(), 'utf8').then(JSON.parse, error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  }
  private async update<T>(edit: (cards: Card[]) => Promise<T> | T) {
    const path = await this.path();
    return withLock(path, async () => {
      const cards = await this.read();
      const result = await edit(cards);
      await atomicWrite(path, JSON.stringify(cards) + '\n');
      return result;
    });
  }
  async view() {
    return (await this.read()).filter(card => !card.closed && !card.obsolete && !(Number(card.until) > Date.now()))
      .map(card => card.id === this.running ? { ...card, recommendation: 'Foreman is researching how this model affects your rules.' } : card.retryAt && !card.recommendation ? { ...card, recommendation: 'Research was interrupted. Foreman will try again.' } : card);
  }
  async wake() {
    const now = Date.now();
    if (!(await this.read()).some(card => card.until && card.until <= now)) return;
    await this.update(cards => {
      for (const card of cards) if (card.until && card.until <= now) delete card.until;
    });
    this.changed();
  }
  async detect(agent: Agent, models: Model[], known: Model[] | undefined) {
    const events = catalogEvents(agent, models, known);
    // A model that leaves the list before its research runs is skipped until the list shows it again.
    const moved = (card: Card) => card.agent === agent && !card.recommendation && !card.closed &&
      Boolean(card.obsolete) === models.some(model => model.id === card.model.id);
    if (!events.length && !(await this.read()).some(moved)) return;
    const changed = await this.update(cards => {
      let changed = false;
      for (const card of cards.filter(moved)) {
        if (card.obsolete) delete card.obsolete;
        else card.obsolete = true;
        changed = true;
      }
      for (const event of events) {
        const id = [event.agent, 'new', event.model.id].join(':');
        if (cards.some(card => card.id === id)) continue;
        cards.push({ ...event, id, recommendation: '', changes: [], sources: [] });
        changed = true;
      }
      return changed;
    });
    if (changed) this.changed();
  }
  start(catalogs: Partial<Record<Agent, Model[]>>) {
    if (!this.enabled || this.active || !this.canRun()) return;
    this.active = true;
    return this.research(catalogs).catch(error => this.store.changes.emit('warning', String(error)))
      .finally(() => { this.active = false; this.running = undefined; });
  }
  private async research(catalogs: Partial<Record<Agent, Model[]>>) {
    const cards = await this.read();
    for (const card of cards) {
      if (!this.canRun()) return;
      if (card.recommendation || card.closed || card.obsolete ||
          !catalogs[card.agent]?.some(model => model.id === card.model.id) ||
          (card.retryAt ?? 0) > Date.now()) continue;
      const settings = await this.store.readSettings();
      const projects = await this.store.listProjects();
      const foreman = projects.find(project => project.id === 'foreman');
      const web = Boolean(foreman && foreman.research_web !== false);
      const rule = await oneShotRule(this.store, settings, foreman ?? {}, 'research', 'small').catch(() => undefined);
      if (!rule || !this.canRun()) return;
      this.running = card.id;
      const rules = configuredRules(settings, projects);
      let result: ReturnType<typeof parseModelResearch> | undefined;
      try {
        const cache = await this.store.path('cache');
        await mkdir(cache, { recursive: true });
        const dir = await mkdtemp(join(cache, 'model-research-'));
        try {
          if (!this.canRun()) return;
          const { parser, exit } = await runAgent({ agent: rule.agent, model: rule.model,
            readonly: true, noTools: !web, webOnly: web, research: true, web, codexOutsideRepo: true,
            requestedEffort: rule.effort === 'auto' ? 'medium' : rule.effort,
            background: true, costStore: this.store, costProject: foreman?.id,
            executable: settings.worker?.executables?.[rule.agent], cwd: dir,
            transcript: join(dir, 'transcript.jsonl'), signal: AbortSignal.timeout(180_000), onEvent: () => {},
            prompt: `Research this new model and numbered model rules as data: ${JSON.stringify({ event: card, catalogs, rules })}.
Find the model's intended use, compare it with the models in the rules using Terminal-Bench, Vals or Artificial Analysis coding scores, and compare reported subscription usage and plan limits.
Use public sources, attribute claims to the sources you list, and say which comparisons are unavailable. Prefer the best fit for each task regardless of allowance.
Use decision "insufficient" if sources are unavailable, "keep" with no changes if the evidence supports keeping current rules, or "change" with at least one listed change.
Explain in plain words which kinds of work should use this model and why, or why to keep the current rules. Keep each section brief.
Compare the subscription plans and usage windows side by side, such as messages per five hours where published. Explicitly identify unknown figures without estimating them.
Return only JSON {decision:"change"|"keep"|"insufficient",purpose:string,benchmarks:string,planLimits:string,recommendation:string,sources:[HTTPS URL],changes:[{index:zero-based rule index,agent:"codex"|"claude",model:available model ID,why:string}]}.
Compare rules across both providers. Propose switches only to the new model.` });
          if (exit !== 0 || parser.error || parser.pause) throw new Error('Model research did not finish.');
          // A finished answer that cannot be read is final. Only an interrupted run is tried again.
          try { result = parseModelResearch(parser.final, card, rules, catalogs); }
          catch { result = failed; }
        } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
      } catch { /* Retry interrupted runs. */ }
      if (result || this.canRun()) await this.update(cards => {
        const current = cards.find(item => item.id === card.id)!;
        if (current.closed || current.obsolete) return;
        if (result) Object.assign(current, result);
        else {
          current.failures = (current.failures ?? 0) + 1;
          current.retryAt = Date.now() + current.failures * 300_000;
          if (current.failures >= 3) Object.assign(current, failed);
        }
      });
      this.running = undefined;
      this.changed();
    }
  }
  async action(id: string, action: unknown) {
    return this.update(cards => {
      const card = cards.find(item => item.id === id && !item.closed && !item.obsolete && !(Number(item.until) > Date.now()));
      if (!card) throw new ForemanError('This recommendation is no longer open.', 409);
      if (action === 'snooze') card.until = Date.now() + 86_400_000;
      else if (action === 'dismiss') card.closed = true;
      else throw new ForemanError('Choose Not now or Dismiss.');
    });
  }
}
