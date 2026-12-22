import { providerLevels, providerWaitReason } from './provider-levels.ts';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { ForemanError, type Agent, type ForemanStore, type ModelRule, type Project, type Settings, type Step, type Task } from '../core/index.ts';
import { ceilings, probeCodex } from './allowance.ts';
import { allowanceLine } from './allowance-wait.ts';
import { fallbackRule, modelRule } from './config.ts';
import { runAgent, runProcess, subscriptionEnvironment } from './runner.ts';

const agents = ['claude', 'codex'] as const;
const grace = 5 * 60000;
export const providerName = (agent: Agent) => agent === 'codex' ? 'Codex' : 'Claude';
type Probe = { installed: boolean; version?: string; signed_in?: boolean };
type Saved = Probe & { key: string; checked: number; since?: number; problem?: 'auth' | 'missing' };
export interface ProviderAvailability {
  on: boolean; usable: boolean; installed?: boolean; version?: string; signed_in?: boolean;
  problem?: 'off' | 'auth' | 'missing' | 'upgrade' | 'limit' | 'ceiling';
  since?: number; until?: number; percent?: number; ceiling?: number; why: string; atCapacity?: boolean;
}
export type ProviderState = Record<Agent, ProviderAvailability>;
const keyFor = (settings: Settings, agent: Agent) => createHash('sha256').update(JSON.stringify(settings.worker?.executables?.[agent] ?? agent)).digest('hex');
const readSaved = async (path: string): Promise<Partial<Record<Agent, Saved>>> => JSON.parse(await textFile(path, '{}'));

export async function recordProviderProbe(store: ForemanStore, settings: Settings, agent: Agent, probe: Probe, checked = Date.now()) {
  const path = await store.path('providers-state.json');
  return withLock(path, async () => {
    const all = await readSaved(path), previous = all[agent];
    if (previous && previous.checked > checked) return previous;
    const problem = !probe.installed ? 'missing' : !probe.signed_in ? 'auth' : undefined;
    const key = keyFor(settings, agent);
    const since = problem ? previous?.key === key && previous.problem === problem ? previous.since ?? checked : checked : undefined;
    const next: Saved = { ...probe, checked, key, since, problem };
    await atomicWrite(path, JSON.stringify({ ...all, [agent]: next }) + '\n');
    if (probe.signed_in) await store.clearChatAuth(agent, checked);
    return next;
  });
}

async function inspect(store: ForemanStore, settings: Settings, agent: Agent) {
  const checked = Date.now();
  const cli = settings.worker?.executables?.[agent];
  const run = (args: string[]) => runProcess(cli?.command ?? agent, [...cli?.args ?? [], ...args], {
    cwd: tmpdir(), env: subscriptionEnvironment(), signal: AbortSignal.timeout(5000),
  });
  let probe: Probe = { installed: false };
  try {
    const version = await run(['--version']);
    if (version.exit === 0) {
      probe = { installed: true, version: version.output.match(/\b\d+\.\d+\.\d+\b/)?.[0], signed_in: false };
      const login = await run(agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status']);
      probe.signed_in = login.exit === 0 && (agent === 'claude' ? JSON.parse(login.output).authMethod === 'claude.ai' : /logged in using chatgpt/i.test(login.output));
    }
  } catch { /* Keep only installation and subscription status, never CLI output. */ }
  return recordProviderProbe(store, settings, agent, probe, checked);
}

const pending = new Map<string, Promise<Saved>>();
export async function providerState(store: ForemanStore, settings: Settings, refresh: boolean | Agent = false, knownTasks?: readonly { worker?: Pick<NonNullable<Task['worker']>, 'pause'> }[]): Promise<ProviderState> {
  const [saved, pauses, tasks, readings] = await Promise.all([
    readSaved(await store.path('providers-state.json')), store.chatPauses(), knownTasks ?? store.listTasks(), store.readAllowance(),
  ]);
  const levels = await providerLevels(store);
  const state = {} as ProviderState;
  await Promise.all(agents.map(async agent => {
    const on = !settings.providers?.[agent]?.off, key = keyFor(settings, agent);
    let probe = saved[agent]?.key === key ? saved[agent] : undefined;
    if (on && (refresh === true || refresh === agent || !probe || Date.now() - probe.checked >= 15 * 60000)) {
      const id = JSON.stringify([store.root, agent, key]);
      const job = pending.get(id) ?? inspect(store, settings, agent).finally(() => pending.delete(id));
      pending.set(id, job);
      probe = await job;
    }
    const { installed, version, signed_in } = probe ?? {};
    const status: ProviderAvailability = { on, installed, version, signed_in, usable: false, why: '' };
    const active = [pauses[agent], ...tasks.map(t => t.worker?.pause)].filter(p => p && p.agent === agent && !('reason' in p && p.reason) && p.until > Date.now()
      && !(p.kind === 'auth' && probe?.signed_in && (p.since ?? p.until - 15 * 60000) <= probe.checked));
    const pause = active.find(p => p?.kind === 'upgrade') ?? active.find(p => p?.kind === 'auth') ?? active[0];
    if (!on) Object.assign(status, { problem: 'off', why: providerName(agent) + ' is turned off.' });
    else if (probe?.problem === 'missing') Object.assign(status, { problem: 'missing', since: probe.since, why: providerName(agent) + ' is not installed.' });
    else if (pause?.kind === 'upgrade') Object.assign(status, { problem: 'upgrade', until: pause.until, why: providerName(agent) + ' failed its upgrade check.' });
    else if (probe?.problem === 'auth' || pause?.kind === 'auth') Object.assign(status, { problem: 'auth', since: probe?.since ?? pause?.since ?? (pause ? pause.until - 15 * 60000 : Date.now()), why: providerName(agent) + ' needs subscription sign-in.' });
    else if (pause) Object.assign(status, { problem: 'limit', until: pause.until, why: providerName(agent) + ' reached its subscription limit.' });
    else Object.assign(status, { usable: true, why: providerName(agent) + ' is available.' });
    const level = levels?.view(agent);
    if (!status.problem && level) {
      if (level.until > Date.now()) Object.assign(status, { problem: 'limit', usable: false, until: level.until, why: providerWaitReason(agent) });
      else status.atCapacity = level.blocked;
    }
    const reading = readings[agent], wait = status.usable && allowanceLine(settings, reading, agent, Date.now());
    if (wait) Object.assign(status, { percent: reading?.percent, ceiling: ceilings(settings)[agent], ...wait });
    state[agent] = status;
  }));
  return state;
}

export async function routingState(store: ForemanStore, settings: Settings, preferred: ModelRule, reviewing = false, knownState?: ProviderState) {
  const state = knownState ?? await providerState(store, settings);
  const ceiling = ceilings(settings).codex;
  if (!state.codex.problem && ceiling !== null && (reviewing || preferred.agent === 'codex' || state[preferred.agent].problem)) {
    const reading = await probeCodex(store, settings, preferred.agent === 'codex' ? preferred.model : '');
    if ((state.codex.ceiling !== undefined) !== Boolean(allowanceLine(settings, reading, 'codex', Date.now()))) return providerState(store, settings);
  }
  return state;
}

export function usableRule(settings: Settings, project: Pick<Project, 'model_rules' | 'model_rules_small' | 'model_rules_by_category'>, step: Step, size: Task['size'], rule: ModelRule, state: ProviderState, now = Date.now(), graceMs = grace): { use: ModelRule; why?: string } | { wait: number; why: string } | { none: true; why: string } {
  const first = state[rule.agent];
  if (!first.problem && !first.atCapacity) return { use: rule };
  // Apply per-step recommendations here when foreman-0166 makes them available.
  const alternate = fallbackRule(settings, project, step, size, rule), other = state[alternate.agent];
  if (!first.problem) return first.atCapacity && !other.problem && !other.atCapacity
    ? { use: alternate, why: providerWaitReason(rule.agent) } : { use: rule };
  if (other.problem) return { none: true, why: 'No AI provider is available for this step. ' + (first.problem === 'ceiling' && other.problem === 'ceiling' ? 'Both Codex and Claude are above the usage limits you set. ' : '') + first.why + ' ' + other.why };
  if (first.problem === 'auth' && first.since !== undefined && now < first.since + graceMs) return { wait: first.since + graceMs, why: first.why + ' Foreman will use ' + providerName(alternate.agent) + ' if sign-in has not recovered within five minutes.' };
  return { use: alternate, why: first.why };
}

export async function oneShotRule(store: ForemanStore, settings: Settings, project: Pick<Project, 'model_rules' | 'model_rules_small' | 'model_rules_by_category'>, step: Step, size?: Task['size']) {
  const preferred = modelRule(settings, project, step, size, step === 'research' ? 'research' : undefined);
  const choice = usableRule(settings, project, step, size ?? 'medium', preferred, await routingState(store, settings, preferred), Infinity);
  if ('use' in choice) return choice.use;
  throw new ForemanError(choice.why, 503, 'PROVIDERS_UNAVAILABLE');
}

export class MissingProvider extends Error {}
export async function runAvailableAgent(store: ForemanStore, settings: Settings, options: Parameters<typeof runAgent>[0]) {
  try { return await runAgent({ ...options, costStore: store }); }
  catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code !== 'ENOENT' || !failure.syscall?.startsWith('spawn ') || !await stat(options.cwd).then(s => s.isDirectory(), () => false)) throw error;
    await recordProviderProbe(store, settings, options.agent, { installed: false });
    throw new MissingProvider(providerName(options.agent) + ' is not installed.');
  }
}
