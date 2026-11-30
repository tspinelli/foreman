import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { guessCategory, plannedCategory, taskCategory } from '../src/core/task-kinds.ts';
import { assignTrialArm, modelRule, resolveEffort } from '../src/worker/config.ts';
import type { ModelRule } from '../src/core/types.ts';

test('deep review stores the strongest model reported by an enabled provider', async t => {
  const { store } = await fixture(t);
  const create = () => store.createTask('trial', { title: 'Compare options', request: '', kind: 'research', deep_review: true });
  await assert.rejects(create(), /Foreman has not found which models are available yet/);
  const weaker: ModelRule = { agent: 'codex', model: 'gpt-6.1-sol' };
  await writeFile(await store.path('models.json'), JSON.stringify({
    agents: { claude: [{ id: 'opus' }, { id: 'fable' }], codex: [{ id: weaker.model }, { id: 'gpt-6-astra' }] },
  }));
  await store.writeProject({ ...await store.getProject('trial'), model_rules: { research: weaker } });
  assert.deepEqual((await create()).deep_review, { agent: 'claude', model: 'fable' });
  await store.writeSettings({ ...await store.readSettings(), providers: { claude: { off: true } } });
  assert.deepEqual((await create()).deep_review, { agent: 'codex', model: 'gpt-6-astra' });
});

test('deep review uses the larger default budget and honors the global override', async t => {
  const { store } = await fixture(t);
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: 'fable' }] } }));
  const create = () => store.createTask('trial', { title: 'Compare options', request: '', kind: 'research', deep_review: true });
  assert.deepEqual((await create()).budget, { minutes: 240, tokens: 10_000_000 });
  const override = { minutes: 180, tokens: 8_000_000 };
  await store.writeSettings({ ...await store.readSettings(), deep_review_budget: override });
  assert.deepEqual((await create()).budget, override);
});

test('second opinion stores the strongest model from the other enabled provider', async t => {
  const { store } = await fixture(t);
  await writeFile(await store.path('models.json'), JSON.stringify({
    agents: { claude: [{ id: 'fable' }], codex: [{ id: 'gpt-6.1-sol' }, { id: 'gpt-6-astra' }] },
  }));
  const create = (deep_review = true) => store.createTask('trial', {
    title: 'Compare options', request: '', kind: 'research', deep_review, second_opinion: true,
  });
  const task = await create();
  assert.deepEqual(task.deep_review, { agent: 'claude', model: 'fable' });
  assert.deepEqual((await store.getTask(task.id)).second_opinion, { agent: 'codex', model: 'gpt-6-astra' });
  await assert.rejects(create(false), /Turn on Deep review to use Second opinion/);
  await store.writeSettings({ ...await store.readSettings(), providers: { codex: { off: true } } });
  await assert.rejects(create(), /Second opinion needs a second AI provider switched on with models available/);
});

test('ordinary research uses the project budget without a deep-review model', async t => {
  const { store } = await fixture(t);
  const budget = { minutes: 35, tokens: 1_500_000 };
  await store.writeProject({ ...await store.getProject('trial'), research_budget: budget });
  await store.writeSettings({ ...await store.readSettings(), deep_review_budget: { minutes: 180, tokens: 8_000_000 } });
  const task = await store.createTask('trial', { title: 'Compare options', request: '', kind: 'research' });
  assert.deepEqual(task.budget, budget);
  assert.equal(Object.hasOwn(task, 'deep_review'), false);
});

test('historical categories use the request, plan or files until the planner or owner assigns a category', async t => {
  assert.equal(guessCategory('Upgrade the dependency'), 'deps');
  assert.equal(guessCategory('Repair it', ['src/ui/styles.css']), 'ui');
  assert.deepEqual(taskCategory({ plan: 'Change the migration' }), { category: 'data', source: 'guess' });
  assert.deepEqual(taskCategory({ kind: 'research' }), { category: 'research', source: 'research' });
  const { store } = await fixture(t);
  const original = await store.createTask('trial', { title: 'Update the button', request: '' });
  const planned = await store.updateTask(original.id, task => ({ ...task, ...plannedCategory(task, 'native'), state: 'running' }));
  assert.deepEqual(taskCategory(planned), { category: 'native', source: 'plan' });
  const corrected = await store.editTask(original.id, { category: 'logic' });
  assert.deepEqual(taskCategory({ ...corrected, ...plannedCategory(corrected, 'native') }), { category: 'logic', source: 'owner' });
  await store.updateTask(original.id, task => ({ ...task, state: 'done' }));
  await assert.rejects(store.editTask(original.id, { category: 'data' }), /finished/);
});

test('matching tasks alternate frozen model rules and retain their assignments after the trial ends', async t => {
  const { store } = await fixture(t);
  const arms: [ModelRule, ModelRule] = [{ agent: 'claude', model: 'opus', effort: 'auto' }, { agent: 'claude', model: 'sonnet', effort: 'low' }];
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: 'opus' }, { id: 'sonnet', efforts: ['low'] }] } }));
  const project = await store.writeProject({ ...await store.getProject('trial'), model_rules_by_category: { research: { plan: arms[1] } },
    effort_trial: { id: 'one', category: 'research', step: 'plan', arms, started: new Date().toISOString() } });
  const create = () => store.createTask(project.id, { title: 'Compare options', request: '', kind: 'research' });
  const tasks = [await create(), await create()];
  const assigned = await Promise.all(tasks.map(task => assignTrialArm(store, project, task, 'plan')));
  assert.deepEqual(assigned.map(task => task.trial_arm?.arm).sort(), [0, 1]);
  assert.deepEqual(modelRule(await store.readSettings(), project, 'research', 'small', 'research'), arms[1]);
  delete project.effort_trial;
  await store.writeProject(project);
  for (const task of assigned) {
    const arm = task.trial_arm!;
    assert.deepEqual(arm.rule, arms[arm.arm]);
    assert.deepEqual((await assignTrialArm(store, project, await store.getTask(task.id), 'plan')).trial_arm, arm);
    assert.equal(resolveEffort(arm.rule, project, task, 'research').requested, arm.arm ? 'low' : 'medium');
  }
  assert.equal((await assignTrialArm(store, project, await create(), 'plan')).trial_arm, undefined);
});
