import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { comparisonHtml } from '../src/ui/model-proposals.js';
import { ruleText } from '../src/ui/insights.js';
import { fixture } from './context-fixture.ts';
import { modelChoices, recommend } from '../src/server/model-choice.ts';
import type { ModelCatalog } from '../src/core/models.ts';
import type { ModelRule } from '../src/core/types.ts';

const catalog: ModelCatalog = { claude: ['haiku', 'sonnet', 'opus'].map(id => ({ id, name: id, about: '', efforts: ['low', 'medium'] })), codex: [] };
const group = (model: string) => ({ rule: { agent: 'claude', model, effort: 'medium' } as ModelRule,
  tasks: 15, accepted: 0.6, stuck: 0, fixes: 0, median_tokens: 10, duration_ms: 100, review_fixed: null, overruled: null });

test('model choice compares supported options on outcomes before speed and tier', () => {
  const light = group('haiku'), strong = group('opus');
  const choose = (base: typeof light, candidate: typeof light) => recommend([base, candidate], base.rule, catalog).recommended;
  const better = { ...strong, accepted: 0.61, stuck: 0.5 };
  assert.equal(choose({ ...light, tasks: 14 }, better), null);
  assert.equal(choose(light, { ...better, tasks: 14 }), null);
  assert.equal(choose(light, better), strong.rule);
  assert.equal(choose(light, { ...group('unreported'), accepted: 1 }), null);
  assert.equal(choose({ ...light, stuck: 0.1 }, { ...strong, fixes: 1 }), strong.rule);
  assert.equal(choose({ ...light, fixes: 1 }, strong), strong.rule);
  assert.equal(choose(light, { ...strong, duration_ms: 1, median_tokens: 1 }), null);
  const middle = { ...group('sonnet'), accepted: better.accepted, stuck: better.stuck };
  assert.equal(recommend([light, middle, { ...better, duration_ms: 1 }], light.rule, catalog).recommended, strong.rule);
  assert.equal(recommend([light, middle, { ...better, median_tokens: 1 }], light.rule, catalog).recommended, strong.rule);
  for (const rule of [light.rule, { ...strong.rule, effort: 'low' as const }]) {
    const base = { ...strong, tasks: 25 }, candidate = { ...light, rule, tasks: 25, accepted: 0.75 };
    assert.equal(choose({ ...base, tasks: 24 }, candidate), null);
    assert.equal(choose(base, { ...candidate, tasks: 24 }), null);
    assert.equal(choose(base, { ...candidate, accepted: 0.74 }), null);
    assert.equal(choose(base, candidate), rule);
  }
  const automatic = { ...strong, rule: { ...strong.rule, effort: 'auto' as const } };
  assert.equal(recommend([automatic, better], automatic.rule, catalog, automatic.rule, 'review').recommended, null);
  const autoLead = { ...automatic, accepted: 0.7 };
  assert.equal(choose(strong, autoLead), null);
  assert.equal(recommend([strong, autoLead], strong.rule, catalog, strong.rule, 'plan').recommended, automatic.rule);
  const html = comparisonHtml({ current: light.rule, recommended: better.rule, groups: [light, better],
    excluded: { guessed: 3, environment: 2, provider: 1 } }, ruleText);
  assert.match(html, /Current: .*15 tasks, 9 accepted unchanged \(60%\), 0 stuck.*Proposed: .*15 tasks/s);
  assert.match(html, /Excluded: 3 guessed, 2 environment/);
});

test('report-only reviews create no model choice group', async t => {
  const { store } = await fixture(t);
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: catalog }));
  const task = await store.createTask('trial', { category: 'ui', title: 'Update the button', request: 'Adjust its layout.' });
  const started = new Date().toISOString();
  await store.writeRun(task.id, { agent: 'claude', step: 'review', model: 'opus', run: 1,
    effort_source: 'auto', effort_requested: 'low', started, ended: started,
    tokens: { input: 1, cached: 0, output: 1 }, session_id: '', exit: 0, commits: [] });
  await store.updateTask(task.id, t => ({ ...t, state: 'done' }));
  const rows = await modelChoices(store, 'trial');
  assert.deepEqual(rows.find(r => r.category === 'ui' && r.step === 'review')!.groups, []);
});

test('finished tasks count once and ceiling fallbacks never change the recommendation', async t => {
  const { store } = await fixture(t);
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: catalog }));
  const finish = async (i: number, fallback = false, agentDefault = false) => {
    const task = await store.createTask('trial', { category: 'ui', title: 'Update the button ' + i, request: 'Adjust its layout.' });
    const started = new Date().toISOString();
    await store.writeRun(task.id, { agent: 'claude', step: 'plan', model: i % 2 ? 'haiku' : 'opus', run: 1,
      effort_source: agentDefault ? 'default' : 'auto', effort_requested: agentDefault ? null : i < 4 ? 'high' : 'medium',
      started, ended: started, tokens: { input: 1, cached: 0, output: 1 }, session_id: '', exit: 0, commits: [],
      ...(fallback ? { fallback: { from: 'codex', reason: 'ceiling' as const } } : {}) });
    await store.updateTask(task.id, t => ({ ...t, state: 'done' }));
  };
  const row = async () => (await modelChoices(store, 'trial')).find(r => r.category === 'ui' && r.step === 'plan')!;
  for (let i = 0; i < 9; i++) await finish(i);
  await finish(11, false, true);
  assert.equal((await row()).recommended, null);
  await finish(9);
  const before = await row();
  assert.equal(before.recommended, null);
  assert.deepEqual(before.groups.filter(g => g.rule.effort === 'auto').map(g => g.tasks), [5, 5]);
  assert.equal(before.groups.find(g => !g.rule.effort)?.tasks, 1);
  await store.noteAllowance('codex', { percent: 99, checked: Date.now(), source: 'probe' });
  await finish(10, true);
  assert.deepEqual(await row(), { ...before, excluded: { ...before.excluded, provider: 1 } });
});

test('Tests/Coding excludes guesses, environment and provider interruptions, old runs and unfinished or cancelled tasks', async t => {
  const { store } = await fixture(t);
  const current = 'gpt-6.3-astra', proposed = 'gpt-6.2-sol';
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { codex: [current, proposed].map(id => ({ id, efforts: ['medium'] })) } }));
  await store.writeTuningSettings({ model_rules_by_category: { tests: { execute: { agent: 'codex', model: current, effort: 'medium' } } } });
  const add = async (model: string, guessed: boolean, events: string[], state: 'done' | 'cancelled' | 'queued' = 'done', days = 1) => {
    const task = await store.createTask('trial', { title: 'Unit tests', request: 'Add fixtures', category: guessed ? undefined : 'tests' });
    const started = new Date(Date.now() - days * 86400000).toISOString();
    await store.writeRun(task.id, { agent: 'codex', model, step: 'code', run: 1, started, ended: started, exit: 0,
      effort_source: model === current ? 'owner' : 'auto', effort_requested: 'medium',
      tokens: { input: 1, cached: 0, output: 1 }, commits: [], session_id: '' });
    for (const type of events) await store.appendEvent(task.id, { type, text: type, data: type === 'check-failed' ? { outcome: 'environment' } : {}, t: started });
    await store.updateTask(task.id, t => ({ ...t, state }));
  };
  for (let i = 0; i < 6; i++) await add(current, i < 4, i < 2 ? [] : i < 4 ? ['request-changes', 'stuck'] : ['request-changes', 'environment']);
  for (let i = 0; i < 18; i++) await add(proposed, i < 10, i < 10 ? [] : i < 14 ? ['request-changes', 'stuck'] : ['request-changes']);
  const row = async () => (await modelChoices(store, 'trial')).find(r => r.category === 'tests' && r.step === 'execute')!;
  const result = await row();
  assert.equal(result.key, null);
  assert.match(result.reason, /Not enough evidence yet: needs 15 more tasks on gpt-6.3-astra medium/);
  assert.deepEqual(result.excluded, { guessed: 14, environment: 2, provider: 0 });
  assert.deepEqual(result.groups.map(g => [g.tasks, g.accepted, g.stuck]), [[8, 0, 0.5]]);
  await add(current, false, [], 'done', 31);
  await add(current, false, [], 'cancelled');
  await add(current, false, [], 'queued');
  await add(current, false, ['limit-paused']);
  await add(current, false, ['allowance-fallback', 'stuck']);
  await add(current, false, ['check-failed']);
  assert.deepEqual(await row(), { ...result, excluded: { ...result.excluded, provider: 2, environment: 3 } });
});
