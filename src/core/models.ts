import { subscriptionEnvironment } from '../worker/runner.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ForemanStore } from './store.ts';
import { withLock } from './files.ts';

type Agent = 'codex' | 'claude';
type Effort = import('./types.ts').Effort;
function efforts(values: unknown[]): Effort[] {
  return [...new Set(values.filter((v): v is Effort => v === 'low' || v === 'medium' || v === 'high'))];
}
interface Model { efforts?: Effort[]; id: string; name: string; about: string; isNew: boolean }
interface Cache {
  checked: string | null;
  agents: Partial<Record<Agent, Model[]>>;
  previous: Partial<Record<Agent, Model[]>>;
  unseen: string[];
  known?: Partial<Record<Agent, Model[]>>;
  stale?: boolean;
  staleProviders?: Agent[];
  enabled?: Agent[];
}
export interface ModelObserver {
  detect(agent: Agent, models: Model[], known: Model[] | undefined): Promise<void>;
  start(catalogs: Partial<Record<Agent, Model[]>>): void;
}
export interface ModelOptions { codex?: string; claude?: string }
const agents: Agent[] = ['codex', 'claude'];
const descriptions: Record<string, string> = {
  fable: 'Most capable, uses the Claude limit fastest.',
  opus: 'Strong reasoning for hard problems.',
  sonnet: 'Faster and lighter on the limit.',
  haiku: 'Fastest, for trivial work.',
};
const run = promisify(execFile);

function codexModels(output: string): Model[] {
  const catalog = JSON.parse(output);
  const rows = Array.isArray(catalog) ? catalog : catalog.models;
  if (!Array.isArray(rows)) throw new Error('No Codex catalog.');
  return rows.filter(row => row.visibility === 'list').map(row => {
    if (typeof row.slug !== 'string' || !row.slug || typeof row.display_name !== 'string' || typeof row.description !== 'string') throw new Error('Invalid Codex model.');
    const levels = Array.isArray(row.supported_reasoning_levels) ? efforts(row.supported_reasoning_levels.map((level: any) => level?.effort ?? level)) : [];
    return { ...(levels.length ? { efforts: levels } : {}), id: row.slug, name: row.display_name, about: row.description, isNew: false };
  });
}
export function defaultCodingModel(models: readonly { id: string }[]): string {
  return ['gpt-6.2-sol', 'gpt-6.1-sol'].find(id => models.some(model => model.id === id)) ?? '';
}

async function discoverModels(agent: Agent, command: string, args: string[], cwd: string) {
  const query = agent === 'codex' ? ['debug', 'models'] : ['--help'];
  const { stdout } = await run(command, [...args, ...query],
    { env: subscriptionEnvironment(), cwd, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 });
  return agent === 'codex' ? codexModels(stdout) : claudeModels(stdout);
}

export function initialCodexModels(cwd: string) {
  return discoverModels('codex', 'codex', [], cwd).catch(() => undefined);
}

function claudeModels(output: string): Model[] {
  const modelHelp = output.match(/--model\b([\s\S]*?)(?=\n\s*-\w|\n\s*--|$)/)?.[1] ?? '';
  // Full model identifiers are examples too; only read the alias part of the help.
  const aliasHelp = modelHelp.split(/\bor (?:a )?full\b/i)[0];
  const examples = aliasHelp.match(/\be\.g\.\s*([\s\S]*?)(?:\)|$)/i)?.[1] ?? '';
  const aliases = [...new Set([...examples.matchAll(/['"]([a-z][a-z0-9_-]*)['"]/g)].map(match => match[1]))];
  if (!aliases.length) throw new Error('No Claude aliases.');
  const help = output.match(/--effort\b([\s\S]*?)(?=\n\s*-\w|\n\s*--|$)/)?.[1] ?? '';
  const levels = efforts(help.match(/\b(?:low|medium|high)\b/g) ?? []);
  return aliases.map(id => ({ ...(levels.length ? { efforts: levels } : {}), id, name: id, about: descriptions[id] ?? 'New Claude model tier.', isNew: false }));
}

export class Models {
  private store: ForemanStore;
  private options: ModelOptions;
  private observer?: ModelObserver;
  constructor(store: ForemanStore, options: ModelOptions = {}, observer?: ModelObserver) {
    this.store = store; this.options = options; this.observer = observer;
  }
  private async read(): Promise<Cache> {
    try { return { checked: null, agents: {}, previous: {}, unseen: [], ...await this.store.readModelCache(parseModelCache, ({ cache }) => cache) }; }
    catch { return { checked: null, agents: {}, previous: {}, unseen: [] }; }
  }
  async get(refresh = false) {
    const path = await this.store.path('models.json');
    return withLock(path, async () => {
      const cache = await this.read();
      const settings = await this.store.readSettings();
      const enabled = agents.filter(agent => !settings.providers?.[agent]?.off);
      if (refresh || enabled.join() !== (cache.enabled ?? agents).join() || (cache.stale && !cache.staleProviders) || !cache.checked || Date.now() - Date.parse(cache.checked) >= 86_400_000) {
        const results = await Promise.allSettled(enabled.map(async agent => {
          const executable = settings.worker?.executables?.[agent];
          return discoverModels(agent, this.options[agent] ?? executable?.command ?? agent,
            this.options[agent] ? [] : executable?.args ?? [], this.store.root);
        }));
        cache.staleProviders = enabled.filter((_, index) => results[index].status === 'rejected');
        cache.stale = cache.staleProviders.length > 0;
        for (const [index, agent] of enabled.entries()) {
          const result = results[index];
          if (result.status !== 'fulfilled') continue;
          const previous = cache.agents[agent];
          const models = result.value.map(model => ({ ...model, isNew: previous !== undefined && !previous.some(old => old.id === model.id) }));
          await this.observer?.detect(agent, models, previous === undefined ? undefined :
            [...(cache.known?.[agent] ?? []), ...(cache.previous[agent] ?? []), ...previous]);
          cache.known ??= {};
          cache.known[agent] = [...new Map([...(cache.known[agent] ?? []), ...(cache.previous[agent] ?? []), ...(previous ?? []), ...models].map(m => [m.id, m])).values()];
          cache.previous[agent] = previous ?? [];
          cache.agents[agent] = models;
          for (const model of models) if (model.isNew && !cache.unseen.includes(model.name)) cache.unseen.push(model.name);
        }
        cache.enabled = enabled;
        cache.checked = new Date().toISOString();
        await this.store.writeModelCache(JSON.stringify(cache, null, 2) + '\n');
      }
      if (settings.coding_default_pending && cache.agents.codex && enabled.includes('codex')) {
        const model = defaultCodingModel(cache.agents.codex);
        await withLock(this.store.root + '/public-settings', () => this.store.writeSettings(current => {
          if (!current.coding_default_pending) return;
          delete current.coding_default_pending;
          const rules = current.model_rules;
          if (!Array.isArray(rules) && rules.execute?.agent === 'codex' && rules.execute.model === '' && !rules.execute.effort) {
            rules.execute = { agent: 'codex', model };
          }
          return current;
        }));
      }
      const fresh = enabled.filter(agent => cache.agents[agent] && !cache.staleProviders?.includes(agent));
      this.observer?.start(Object.fromEntries(fresh.map(agent => [agent, cache.agents[agent]])));
      const list = (agent: Agent) => [{ id: '', name: `${agent === 'codex' ? 'Codex' : 'Claude'}'s own default`, about: '', isNew: false }, ...cache.agents[agent] ?? []];
      return { checked: cache.checked, agents: { codex: list('codex'), claude: list('claude') }, ...(cache.stale ? { stale: true } : {}) };
    });
  }
  async seen() {
    const path = await this.store.path('models.json');
    return withLock(path, async () => {
      const cache = await this.read(); cache.unseen = [];
      await this.store.writeModelCache(JSON.stringify(cache, null, 2) + '\n');
      return { ok: true };
    });
  }
  async notices() {
    await this.get();
    const { unseen } = await this.read();
    return unseen.length ? [{ kind: 'models', text: `New models are available: ${unseen.join(', ')}`, href: '/settings' }] : [];
  }
  async warnings(rules: Record<string, { agent: Agent; model: string }>) {
    await this.get();
    const { agents } = await this.read();
    return Object.entries(rules).filter(([, rule]) => rule.model && agents[rule.agent] && !agents[rule.agent]!.some(model => model.id === rule.model))
      .map(([step, rule]) => `${step}: ${rule.model} is no longer offered by ${rule.agent}.`);
  }
}

export type ModelCatalog = Record<Agent, { id: string; name: string; about: string; efforts?: Effort[] }[]>;
const fallback: ModelCatalog = {
  claude: ['opus', 'sonnet', 'haiku', 'fable'].map(id => ({ id, name: id, about: descriptions[id] })),
  codex: [
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', about: 'Everyday coding model.' },
    { id: 'gpt-6-astra', name: 'GPT-6 Astra', about: 'Strong reasoning for the hardest problems.' },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', about: 'Lighter and quicker for small work.' },
  ],
};
function catalog(cache: Partial<Cache>, historical: boolean, reportedOnly: boolean): ModelCatalog {
  return Object.fromEntries(agents.map(agent => {
    const list = cache.agents?.[agent] ?? (reportedOnly ? [] : fallback[agent]);
    return [agent, [{ id: '', name: "CLI's own default", about: '' }, ...list,
      ...(historical ? [...fallback[agent],
        ...(agent === 'codex' ? [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', about: 'Everyday coding model.' }] : []),
        ...(cache.known?.[agent] ?? []), ...(cache.previous?.[agent] ?? [])] : [])]];
  })) as ModelCatalog;
}
function parseModelCache(source: string) {
  const cache: Partial<Cache> = JSON.parse(source);
  const catalogs = [catalog(cache, false, false), catalog(cache, false, true), catalog(cache, true, false), catalog(cache, true, true)];
  return { cache, catalogs };
}

/** Use the last discovered catalog without spawning a CLI from validation or a checker. */
export async function modelCatalog(store: ForemanStore, historical = false, reportedOnly = false): Promise<ModelCatalog> {
  const index = Number(historical) * 2 + Number(reportedOnly);
  try { return await store.readModelCache(parseModelCache, ({ catalogs }) => catalogs[index]); }
  catch { return structuredClone(catalog({}, historical, reportedOnly)); }
}
