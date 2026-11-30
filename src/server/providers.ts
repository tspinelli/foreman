import type { Agent, ForemanStore, ModelRule, Project } from '../core/index.ts';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { modelCatalog, type Models } from '../core/models.ts';
import { deepReviewBudget } from '../core/settings.ts';
import { currentReading } from '../worker/allowance.ts';
import { criticRule, modelRule, reviewRule, secondOpinionAvailable } from '../worker/config.ts';
import { providerName, providerState, recordProviderProbe, usableRule } from '../worker/providers.ts';
import { testProvider } from './health.ts';

export const agents = ['codex', 'claude'] as const;
type LastTest = { at: string; status: string; message: string };
type LastTests = Partial<Record<Agent, LastTest>>;

const pendingTests = new Map<string, Promise<LastTest>>();

export async function checkProvider(store: ForemanStore, agent: Agent, idle: () => Promise<boolean>, models: Models) {
  const key = JSON.stringify([store.root, agent]);
  const pending = pendingTests.get(key);
  if (pending) return pending;
  const test = run().finally(() => pendingTests.delete(key));
  pendingTests.set(key, test);
  return test;

  async function run(): Promise<LastTest> {
    await models.get(true);
    const settings = await store.readSettings(), started = Date.now();
    const { status, message, installed, version, signed_in } = await testProvider(store, settings, agent, idle);
    if (installed !== undefined && (status !== 'fail' || !signed_in)) await recordProviderProbe(store, settings, agent, { installed, version, signed_in }, started);
    const result = { at: new Date().toISOString(), status, message };
    const path = await store.path('provider-tests.json');
    await withLock(path, async () => {
      const tests: LastTests = JSON.parse(await textFile(path, '{}'));
      await atomicWrite(path, JSON.stringify({ ...tests, [agent]: result }));
    });
    store.changes.emit('change', { path });
    return result;
  }
}

export async function researchOptions(store: ForemanStore) {
  const settings = await store.readSettings();
  return { deep_review_budget: deepReviewBudget(settings), second_opinion_available: await secondOpinionAvailable(store, settings) };
}

export async function providerView(store: ForemanStore, projectId?: string | null) {
  const settings = await store.readSettings();
  const project = projectId ? await store.getProject(projectId) : {} as Project;
  const state = await providerState(store, settings);
  const catalog = await modelCatalog(store, false, true), allowance = await store.readAllowance();
  const tests: LastTests = JSON.parse(await textFile(await store.path('provider-tests.json'), '{}'));
  const providers = Object.fromEntries(agents.map(agent => [agent, { ...state[agent], model_count: catalog[agent].filter(m => m.id).length,
    allowance: currentReading(allowance[agent]), last_test: tests[agent] }]));
  const routes = (['small', 'medium', 'large'] as const).flatMap(size => {
    const now = Date.now();
    const route = (step: 'plan' | 'code' | 'review' | 'research' | 'security' | 'critic', configured: ModelRule) => {
      const decision = usableRule(settings, project, step === 'critic' ? 'plan' : step, size, configured, state, now);
      return { step, size, configured, using: 'use' in decision ? decision.use : null, why: decision.why };
    };
    const plan = route('plan', modelRule(settings, project, 'plan', size));
    const code = route('code', modelRule(settings, project, 'code', size));
    const review = modelRule(settings, project, 'review', size);
    const reviewer = reviewRule(review, code.using ?? code.configured, state, catalog);
    const critic = criticRule(settings, project, size, plan.using ?? plan.configured, state, catalog);
    const independent = (step: 'review' | 'security' | 'critic', configured: ModelRule, chosen: typeof reviewer) => {
      const author = step === 'critic' ? plan.using ?? plan.configured : code.using ?? code.configured;
      const preferred = state[configured.agent].problem ? configured : reviewRule(configured, author.agent);
      if (step !== 'critic' && state[preferred.agent].problem === 'auth') {
        const signIn = route(step, preferred);
        if (!signIn.using) return { ...signIn, configured };
      }
      const row = route(step, chosen);
      const reason = chosen.independence === 'other-provider' ? 'this step uses a different provider from its author'
        : chosen.independence === 'other-model' ? 'only one provider is available, so this step uses a different model'
        : 'only one model is available, so this step uses a fresh session';
      return { ...row, configured, why: row.why ?? (state[configured.agent].problem ? state[configured.agent].why : reason) };
    };
    return [plan, code, independent('review', review, reviewer), independent('security', review, reviewer), route('research', modelRule(settings, project, 'research', size)),
      independent('critic', plan.configured, critic)];
  });
  return { providers, routes };
}

export function providerLines(state: Awaited<ReturnType<typeof providerState>>) {
  return agents.flatMap(agent => {
    if (state[agent].usable) return [];
    const alternate = agent === 'claude' ? 'codex' : 'claude';
    const waiting = state[agent].problem === 'auth' && state[agent].since !== undefined && Date.now() < state[agent].since! + 300000;
    const routing = waiting && state[alternate].usable ? 'Task steps wait briefly for sign-in before switching to ' + providerName(alternate) + '.' : state[alternate].usable ? 'Foreman uses ' + providerName(alternate) + ' for new runs.' : 'New runs wait for a usable provider.';
    return [{ agent, problem: state[agent].problem, text: state[agent].why + ' ' + routing }];
  });
}

export function providerNotices(lines: ReturnType<typeof providerLines>) {
  return lines.map(row => ({ kind: 'provider', text: row.text, href: '/settings#providers' }));
}
