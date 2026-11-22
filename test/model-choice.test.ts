import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { modelChoices, recommend } from '../src/server/model-choice.ts';
import type { ModelCatalog } from '../src/core/models.ts';
import type { ModelRule } from '../src/core/types.ts';

const catalog: ModelCatalog = { claude: ['haiku', 'opus'].map(id => ({ id, name: id, about: '', efforts: ['medium'] })), codex: [] };
const group = (model: string) => ({ rule: { agent: 'claude', model, effort: 'medium' } as ModelRule,
  tasks: 5, accepted: 1, stuck: 0, fixes: 0, guessed: 0, duration_ms: 100, review_fixed: null, overruled: null });

test('model choice compares supported options on outcomes before speed and tier', () => {
  const light = group('haiku'), strong = group('opus');
  const choose = (options: Parameters<typeof recommend>[0]) => {
    const result = recommend(options, strong.rule, catalog);
    assert.doesNotMatch(result.reason, /token|cost|\$|allowance|limit|ceiling/i);
    return result;
  };
  assert.equal(choose([light]).recommended, null);
  assert.equal(choose([{ ...light, tasks: 4 }, { ...strong, tasks: 8 }]).recommended, null);
  const sparse = { ...strong, tasks: 1, rule: { ...strong.rule, effort: 'auto' as const } };
  assert.equal(choose([light, strong, sparse]).recommended, light.rule);
  assert.equal(choose([strong, group('unreported')]).recommended, null);
  assert.equal(choose([strong, { ...light, rule: { ...light.rule, effort: 'high' } }]).recommended, null);
  assert.equal(choose([{ ...light, accepted: 0.6 }, { ...strong, stuck: 0.8 }]).recommended, strong.rule);
  assert.equal(choose([{ ...light, stuck: 0.4 }, { ...strong, fixes: 1 }]).recommended, strong.rule);
  assert.equal(choose([{ ...light, fixes: 1, review_fixed: 1 }, { ...strong, review_fixed: 0 }]).recommended, strong.rule);
  assert.equal(choose([{ ...light, review_fixed: 0.4 }, { ...strong, review_fixed: 0.8 }]).recommended, strong.rule);
  assert.equal(choose([{ ...light, overruled: 0.4 }, { ...strong, overruled: 0 }]).recommended, strong.rule);
  const faster = choose([{ ...light, duration_ms: 200 }, strong]);
  assert.equal(faster.recommended, strong.rule);
  assert.match(faster.reason, /faster.*tie-break/);
  for (const duration_ms of [110, null]) {
    const lighter = choose([{ ...light, duration_ms, review_fixed: 0 }, strong]);
    assert.equal(lighter.recommended, light.rule);
    assert.match(lighter.reason, /lighter.*tie-break/);
  }
});

test('report-only reviews create no model choice group', async t => {
  const { store } = await fixture(t);
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: catalog }));
  const task = await store.createTask('trial', { title: 'Update the button', request: 'Adjust its layout.' });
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
    const task = await store.createTask('trial', { title: 'Update the button ' + i, request: 'Adjust its layout.' });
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
  assert.deepEqual(before.recommended, { agent: 'claude', model: 'haiku', effort: 'auto' });
  assert.deepEqual(before.groups.filter(g => g.rule.effort === 'auto').map(g => g.guessed), [5, 5]);
  assert.equal(before.groups.find(g => !g.rule.effort)?.tasks, 1);
  await store.noteAllowance('codex', { percent: 99, checked: Date.now(), source: 'probe' });
  await finish(10, true);
  assert.deepEqual(await row(), before);
});
