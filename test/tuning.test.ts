import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Project, Settings } from '../src/core/types.ts';
import { modelRule, reviewRule } from '../src/worker/config.ts';
import { usageInsights } from '../src/server/insights.ts';
import { tuningJournal, tuningState } from '../src/server/tuning.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { summary } from '../src/server/summary.ts';
import { fixture } from './server-fixture.ts';
import { fixture as contextFixture } from './context-fixture.ts';

const claude = (model: string) => ({ agent: 'claude' as const, model });
const codex = (model: string) => ({ agent: 'codex' as const, model });
test('small models resolve each precedence level; other sizes ignore small rules and review differs', () => {
  const settings = { model_rules: { plan: claude('opus'), execute: codex('gpt-6.1-sol'), review: claude('opus') }, model_rules_small: { plan: claude('sonnet') } } as Settings;
  const project = { model_rules: { plan: claude('fable') }, model_rules_small: { plan: claude('haiku'), execute: claude('sonnet'), review: claude('haiku') } } as Project;
  assert.deepEqual(modelRule(settings, project, 'plan', 'small'), claude('haiku'));
  delete project.model_rules_small!.plan;
  assert.deepEqual(modelRule(settings, project, 'plan', 'small'), claude('fable'));
  delete project.model_rules!.plan;
  assert.deepEqual(modelRule(settings, project, 'plan', 'small'), claude('sonnet'));
  delete settings.model_rules_small!.plan;
  assert.deepEqual(modelRule(settings, project, 'plan', 'small'), claude('opus'));
  settings.model_rules = {};
  assert.deepEqual(modelRule(settings, project, 'plan', 'small'), claude('opus'));
  settings.model_rules = { plan: claude('fable') };
  settings.model_rules_small = { plan: claude('haiku') };
  for (const size of ['medium', 'large'] as const) assert.deepEqual(modelRule(settings, project, 'plan', size), claude('fable'));
  const coder = modelRule(settings, project, 'code', 'small');
  assert.equal(reviewRule(modelRule(settings, project, 'review', 'small'), coder.agent).agent, 'codex');
  assert.deepEqual(reviewRule(codex('gpt-6.1-sol'), 'claude'), codex('gpt-6.1-sol'));
});

test('independent review follows the actual author and uses only offered same-provider models', async t => {
  const offered = (id: string) => ({ id, name: id, about: '' });
  const state = { claude: { on: true }, codex: { on: true } };
  const catalog = { claude: ['haiku', 'opus', 'sonnet'].map(offered), codex: [] };
  assert.deepEqual(reviewRule(claude('haiku'), claude('sonnet'), state, catalog), { ...codex('gpt-6.1-sol'), independence: 'other-provider' });
  state.codex.on = false;
  assert.deepEqual(reviewRule(codex('gpt-6.1-sol'), claude('sonnet'), state, catalog), { ...claude('opus'), independence: 'other-model' });
  catalog.claude = ['', 'sonnet'].map(offered);
  assert.deepEqual(reviewRule(claude('opus'), claude('sonnet'), state, catalog), { ...claude('sonnet'), independence: 'fresh-session' });
  const { store } = await contextFixture(t), project = await store.getProject('trial');
  const task = await store.createTask(project.id, { title: 'Independent review', request: 'The original request' });
  const prompt = await promptFor(store, { ...project, rules: 'PROJECT_RULE' }, { ...task, plan: 'The approved plan', result: 'AUTHOR_REASONING', owner_notes: 'OLD_DISCUSSION' }, 'review', 'The patch', [], {}, 'fresh-session');
  for (const text of ['The original request', 'The approved plan', 'The patch', 'PROJECT_RULE', 'Foreman owns preparation and builds.', 'Assume this change is wrong until the diff proves otherwise.']) assert.ok(prompt.includes(text));
  assert.doesNotMatch(prompt, /AUTHOR_REASONING|OLD_DISCUSSION/);
  assert.match(prompt, /Block only on a fault met in normal use.*put it in notes\. Within that limit: Permanent loss.*is BLOCKING/);
  const security = await promptFor(store, project, task, 'security', 'The patch', [], {}, 'fresh-session');
  assert.match(security, /Permanent loss.*is BLOCKING/);
  assert.doesNotMatch(security, /Block only on a fault met in normal use/);
});

async function evidence(store: Awaited<ReturnType<typeof fixture>>['store']) {
  const task = await store.createTask('ibird-react', { title: 'Small change', request: 'A task.' });
  await store.updateTask(task.id, t => ({ ...t, size: 'small' }));
  for (let run = 1; run <= 3; run++) {
    const started = new Date(Date.now() - run * 1000).toISOString();
    await store.recordRun(task.id, { run, agent: 'claude', model: 'opus', step: run === 3 ? 'review' : 'plan', started, ended: started, exit: 0, tokens: { input: 1000, output: 100, cached: 500 }, commits: [], session_id: '' });
  }
  return store.getTask(task.id);
}

test('usage groups step, model and effort with estimated costs, turns and completed outcomes', async t => {
  const { store } = await fixture(t);
  const done = await store.createTask('ibird-react', { title: 'Landed task', request: 'A task.' });
  const cancelled = await store.createTask('ibird-react', { title: 'Cancelled task', request: 'A task.' });
  const active = await store.createTask('ibird-react', { title: 'Active task', request: 'A task.' });
  await store.updateTask(done.id, task => ({ ...task, state: 'done' }));
  await store.updateTask(cancelled.id, task => ({ ...task, state: 'cancelled' }));
  const time = (offset: number) => new Date(Date.now() - 60000 + offset * 1000).toISOString();
  const record = async (id: string, run: number, model: string, output: number, cost?: number, turns?: number, chat = false) => {
    await store.recordRun(id, { run, agent: 'claude', model, step: chat ? 'chat' : 'code', ...(chat ? { chat_step: 'code' as const } : {}),
      started: time(run * 2), ended: time(run * 2 + 1), exit: 0, tokens: { input: 100, cached: 0, output }, commits: [], session_id: '',
      ...(cost === undefined ? {} : { usage: { total_cost_usd: cost, num_turns: turns, duration_ms: 2000, subtype: 'success', cost_is_estimate: true, session_id: '', usage: { input_tokens: 100, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {} } }) });
  };
  await record(done.id, 1, 'sonnet', 10, 1, 2);
  await store.appendEvent(done.id, { t: time(3), type: 'check-failed', text: 'Check failed', data: {} });
  await record(done.id, 2, 'sonnet', 30, 3, 6, true);
  await store.appendEvent(done.id, { t: time(5), type: 'request-changes', text: 'Owner change', data: {} });
  await record(done.id, 3, 'sonnet', 50, 0);
  await record(cancelled.id, 1, 'sonnet', 70);
  await record(active.id, 1, 'sonnet', 90);
  await record(active.id, 2, '', 20);
  const report = await usageInsights(store);
  assert.deepEqual(report.by_step_model, [
    { step: 'code', model: 'claude sonnet', effort: null, runs: 5, cost_runs: 2, median_cost: 2, total_cost: 4, median_output: 50, median_turns: 4, success_rate: 0.25 },
    { step: 'code', model: 'claude default', effort: null, runs: 1, cost_runs: 0, median_cost: null, total_cost: null, median_output: 20, median_turns: null, success_rate: null },
  ]);
});

test('project and global manual settings remain validated', async t => {
  const { store, json } = await fixture(t), p = await store.getProject('ibird-react');
  assert.equal((await json('/api/settings', 'PUT', { model_rules_small: { plan: claude('nonexistent') } })).status, 400);
  assert.equal((await json('/api/settings', 'PUT', { model_rules_small: { nonsense: claude('sonnet') } })).status, 400);
  assert.equal((await json('/api/settings', 'PUT', { model_rules_small: { plan: claude('haiku') } })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { model_rules_small: { plan: null } })).status, 200);
  assert.deepEqual((await store.readSettings()).model_rules_small, {});
  // Avoid repository inspection for saveProject by using a temporary git repo.
  const { execFile } = await import('node:child_process'); const { promisify } = await import('node:util');
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: store.root });
  await git('init', '--quiet', '-b', 'main', join(store.root, 'repo'));
  await git('-C', join(store.root, 'repo'), '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Initial');
  const save = await json('/api/projects/' + p.id, 'PUT', { repo: join(store.root, 'repo'), base: 'main', model_rules: { plan: claude('sonnet') }, model_rules_small: { review: '' }, auto_tune: false });
  assert.equal(save.status, 200); assert.equal(save.data.project.auto_tune, undefined);
  assert.equal(save.data.project.model_rules_small.review, undefined);
  assert.equal((await json('/api/projects/' + p.id, 'PUT', { model_rules: { execute: { agent: 'other', model: '' } } })).status, 400);
});

async function reported(store: Awaited<ReturnType<typeof fixture>>['store']) {
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: {
    claude: ['sonnet', 'opus'].map(id => ({ id, name: id, about: '', efforts: ['low', 'high'] })),
  } }));
}
// Retired actions must stay unavailable to old pages and saved journals.
test('research produces owner-only sourced guidance with reported models and efforts', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  await reported(store);
  const endpoint = '/api/projects/ibird-react/tuning', key = 'guidance:old';
  const proposal = { key, category: 'ui', step: 'plan', from: claude('opus'), to: { ...claude('sonnet'), effort: 'low' },
    why: 'Suitable for interface planning.', sources: [{ url: 'https://example.com/guide', title: 'Model guide', date: '2025-01-01' }] };
  await writeFile(await store.path('projects', 'ibird-react', 'tuning.json'), JSON.stringify({
    history: [], remembered: [], guidance: { reviewed: '2025-01-01', proposals: [proposal] },
  }));
  assert.equal((await json(endpoint + '/review', 'POST', {})).status, 404);
  const state = await json(endpoint);
  assert.equal(state.status, 200);
  assert.equal(state.data.guidance, undefined);
  const row = state.data.rows.find((r: any) => r.category === proposal.category && r.step === proposal.step);
  assert.deepEqual(row.current, proposal.from);
  assert.equal(row.recommended, null);
  assert.equal(row.key, null);
  assert.equal((await json(endpoint + '/apply', 'POST', { key })).status, 409);
  assert.equal((await json(endpoint + '/apply', 'POST', { keys: [key] })).status, 409);
  assert.equal((await json(endpoint + '/dismiss', 'POST', { key })).status, 409);
  assert.equal((await store.getProject('ibird-react')).model_rules_by_category, undefined);
  const journal = await tuningJournal(store, 'ibird-react');
  assert.deepEqual(journal.history, []);
  assert.deepEqual(journal.remembered, []);
  assert.equal(journal.dismissed, undefined);
});

test('evidence recommendations wait for scoped Apply and support Undo and Dismiss', async t => {
  const { store, json } = await fixture(t);
  await reported(store);
  const id = 'ibird-react', project = '/api/projects/' + id + '/tuning', global = '/api/tuning';
  for (let i = 0; i < 50; i++) {
    const task = await store.createTask(id, { category: 'ui', title: 'UI edit', request: 'Change the sidebar.' });
    const at = new Date().toISOString();
    await store.recordRun(task.id, { run: 1, ...claude(i < 25 ? 'opus' : 'sonnet'), step: 'plan', started: at, ended: at, exit: 0,
      tokens: { input: i < 25 ? 1 : 5000, cached: 0, output: 1 }, commits: [], session_id: '' });
    if (i < 25) await store.appendEvent(task.id, { t: at, type: 'request-changes', text: 'Change', data: {} });
    await store.updateTask(task.id, t => ({ ...t, state: 'done' }));
    if (i === 38) assert.ok(!(await tuningState(store, id)).rows.some(r => r.key));
  }
  const row = (state: any) => state.rows.find((r: any) => r.category === 'ui' && r.step === 'plan');
  const local = row((await json(project)).data), pooled = row((await json(global)).data);
  assert.equal(local.recommended.model, 'sonnet'); assert.match(local.reason, /accepted/);
  assert.equal((await json(global + '/apply', 'POST', { keys: [pooled.key] })).status, 200);
  assert.equal((await json(project + '/apply', 'POST', { key: local.key })).status, 409);
  assert.equal((await json(global + '/undo', 'POST', { id: (await tuningJournal(store)).history[0].id })).status, 200);
  assert.equal((await json(global + '/auto', 'POST', { auto: true })).status, 404);
  assert.deepEqual((await tuningJournal(store, id)).history, []);
  assert.equal(row((await json(project)).data).key, local.key);
  const approval = await json(project + '/apply', 'POST', { key: local.key });
  assert.equal(approval.status, 200);
  const applied = approval.data.applied;
  assert.equal(applied.by, 'you'); assert.equal(applied.changes[0].before, 'inherited');
  assert.match((await summary(store)).tuning[0], /UI and styling/);
  assert.equal((await json(project + '/undo', 'POST', { id: applied.id })).status, 200);
  assert.equal((await json(project + '/dismiss', 'POST', { key: local.key })).status, 200);
  assert.equal(row((await json(project)).data).key, null);
  assert.equal((await tuningJournal(store, id)).history.length, 1);
  assert.equal((await tuningJournal(store)).history.length, 1);
});

test('Research Coding Apply changes routing in both scopes and never records repeats', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const id = 'ibird-react';
  const from = { ...codex('gpt-6.1-sol'), effort: 'auto' as const };
  const to = { ...codex('gpt-6.2-sol'), effort: 'auto' as const };
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { codex: [from, to].map(({ model }) => ({ id: model, name: model, about: '' })) } }));
  await store.writeTuningSettings({ model_rules_by_category: { research: { execute: from, plan: from } } });
  for (let i = 0; i < 30; i++) {
    const task = await store.createTask(id, { title: 'Compare report formats', request: 'Compare export formats.' },
      task => ({ ...task, category: 'research', category_source: 'owner', state: 'done' }));
    const started = new Date().toISOString();
    if (i < 15) await store.appendEvent(task.id, { t: started, type: 'request-changes', text: 'Change', data: {} });
    for (const [run, step] of [[1, 'plan'], [2, 'code']] as const) {
      await store.recordRun(task.id, { run, ...(i < 15 ? from : to), step, started, ended: started, exit: 0,
        effort_source: 'auto', effort_requested: 'medium', tokens: { input: 1, output: 1, cached: 0 }, commits: [], session_id: '' });
    }
  }
  const researchCode = (data: Awaited<ReturnType<typeof tuningState>>) => data.rows.find(row => row.category === 'research' && row.step === 'execute')!;
  for (const scope of [id, undefined]) {
    const url = scope ? `/api/projects/${scope}/tuning` : '/api/tuning';
    const row = researchCode((await json(url)).data);
    assert.deepEqual(row.current, from);
    assert.ok(row.key);
    const result = await json(url + '/apply', 'POST', { key: row.key });
    assert.equal(result.status, 200);
    const applied = researchCode(result.data);
    assert.deepEqual(applied.current, to);
    assert.equal(applied.source, `${scope ? 'Project' : 'Global'} rule for this kind`);
    assert.equal(applied.key, null);
    const settings = await store.readSettings(), project = scope ? await store.getProject(scope) : {} as Project;
    for (const size of ['small', 'medium', 'large'] as const) for (const step of ['code', 'check'] as const) {
      assert.deepEqual(modelRule(settings, project, step, size, 'research'), to);
    }
    const planKey = result.data.rows.find((r: typeof row) => r.category === 'research' && r.step === 'plan')?.key;
    assert.ok(planKey);
    const keys = [row.key, planKey];
    const mixed = await json(url + '/apply', 'POST', { keys });
    assert.equal(mixed.status, 200);
    assert.equal(mixed.data.applied.key, planKey);
    assert.deepEqual(mixed.data.applied.changes.map((c: {step: string}) => c.step), ['plan']);
    const repeat = await json(url + '/apply', 'POST', { keys });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.message, 'That setting is already in place.');
    assert.equal((await tuningJournal(store, scope)).history.length, 2);
  }
  const journal = await tuningJournal(store), [first, second] = journal.history;
  const noOp = { ...first.changes[0], before: to };
  second.changes.unshift(noOp);
  for (let i = 0; i < 3; i++) journal.history.push({ ...first, id: `repeat-${i}`, changes: [noOp] });
  const history = await store.path('tuning.json'), saved = JSON.stringify(journal);
  await writeFile(history, saved);
  const displayed = (await tuningState(store)).history;
  assert.equal(displayed.length, 3);
  assert.deepEqual(displayed[1].changes, second.changes.slice(1));
  assert.equal(displayed[2].repeatCount, 3);
  assert.equal((await json('/api/tuning/undo', 'POST', { id: displayed[2].id })).status, 409);
  assert.equal(await readFile(history, 'utf8'), saved);
});

test('agent settings review accepts JSON wrapped in prose and a code fence', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  assert.equal((await json('/api/tuning/review', 'POST', { notes: 'Old review' })).status, 404);
  assert.deepEqual((await tuningJournal(store)).history, []);
});

test('structured guidance keeps owner notes and records a shared Apply all reason once', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  await reported(store);
  const rules = { ui: { plan: claude('sonnet') }, logic: { plan: claude('sonnet') } };
  await store.writeTuningSettings({ model_rules_by_category: rules });
  const why = 'Suitable for short planning tasks.';
  const changes = ['ui', 'logic'].map(category => ({ category, scope: 'all', step: 'plan', before: 'inherited', after: claude('sonnet'), why }));
  const entry = { id: 'old', key: 'guidance:ui,guidance:logic', source: 'agent', by: 'you', why, changes };
  await writeFile(await store.path('tuning.json'), JSON.stringify({ history: [entry], remembered: [], guidance: { notes: { sources: ['Old note'] } } }));
  const state = await tuningState(store);
  assert.deepEqual(state.history, [entry]);
  assert.equal('guidance' in state, false);
  assert.equal('guidance' in await tuningJournal(store), false);
  assert.deepEqual((await store.readSettings()).model_rules_by_category, rules);
  assert.equal((await json('/api/tuning/undo', 'POST', { id: entry.id })).status, 200);
  assert.deepEqual((await store.readSettings()).model_rules_by_category, { ui: {}, logic: {} });
});

test('worker prompts keep rules before task text', async t => {
  const { store } = await contextFixture(t), p = await store.getProject('trial');
  const task = await store.createTask(p.id, { title: 'Small change', request: 'A task.' });
  p.rules = 'FIXED_RULE_TEXT';
  for (const step of ['plan', 'code', 'fix'] as const) {
    const prompt = await promptFor(store, p, task, step);
    assert.ok(prompt.indexOf('FIXED_RULE_TEXT') < prompt.indexOf('Title:'));
    assert.match(prompt, /^FOREMAN_STEP: [^\n]+\n[\s\S]*?Project rules:[\s\S]*?FIXED_RULE_TEXT[\s\S]*?Boundaries: no push/);
    assert.ok(prompt.includes('Request:\nA task.'));
  }
});

test('coding and fix prompts allow only the configured type check before handoff', async t => {
  const { store } = await contextFixture(t), project = await store.getProject('trial');
  const task = await store.createTask(project.id, { title: 'Check types', request: 'Update the footer.' });
  const unsafe = ['npm run build', 'tsc --noEmit && npm test'];
  const suppressionRule = 'Do not silence type errors with any, @ts-ignore or @ts-expect-error.';
  for (const step of ['plan', 'code', 'fix'] as const) {
    const prompt = await promptFor(store, { ...project, checks: [...unsafe, 'npm run types'] }, task, step);
    assert.equal(prompt.includes('the configured type check "npm run types" at most twice in this run'), step !== 'plan');
    assert.equal(prompt.includes(suppressionRule), step !== 'plan');
    if (step !== 'plan') {
      assert.ok(prompt.includes('the configured type check "npm run types" at most twice in this run, provided it only checks types and never builds, installs, runs a simulator or runs the full test suite. ' + suppressionRule));
    }
    assert.doesNotMatch(await promptFor(store, { ...project, checks: unsafe }, task, step), /the configured type check|Do not silence type errors/);
  }
});

test('a failed history write restores project settings instead of leaving an unrecorded Apply', async t => {
  const { store, json } = await fixture(t); await evidence(store);
  const before = await store.getProject('ibird-react'), write = store.writeProject.bind(store);
  const historyPath = await store.path('projects', before.id, 'tuning.json');
  await reported(store);
  let fail = true;
  t.mock.method(store, 'writeProject', async (project: import('../src/core/types.ts').Project) => {
    const saved = await write(project);
    if (fail) { fail = false; await mkdir(historyPath); }
    return saved;
  });
  assert.equal((await json('/api/projects/ibird-react/tuning/apply', 'POST', { category: 'ui', step: 'plan', from: claude('opus'), to: claude('sonnet') })).status, 500);
  assert.deepEqual(await store.getProject(before.id), before);
  await rm(historyPath, { recursive: true });
  assert.deepEqual((await tuningJournal(store, before.id)).history, []);
});

test('small-task trials retain sparse evidence, count all runs, and revert worse outcomes hourly', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const id = 'ibird-react', endpoint = '/api/projects/' + id + '/tuning/trial';
  const before = (await tuningState(store, id)).current.small;
  const task = await store.createTask(id, { category: 'ui', title: 'Small edit', request: 'Update the footer.' });
  for (let run = 1; run <= 3; run++) {
    const at = new Date(Date.now() - (4 - run) * 1000).toISOString();
    if (run > 1) await store.appendEvent(task.id, { t: at, type: run === 2 ? 'retried' : 'check-failed', text: 'Another pass', data: {} });
    await store.recordRun(task.id, { run, ...codex('gpt-6.1-sol'), step: 'code', started: at, ended: at, exit: 0,
      effort_requested: 'low', effort_source: 'trial', tokens: { input: 20, cached: 5, output: 10 }, commits: [], session_id: '' });
  }
  await store.updateTask(task.id, task => ({ ...task, size: 'small', state: 'done' }));
  for (const action of ['start', 'keep', 'stop']) {
    assert.equal((await json(endpoint, 'POST', { action, step: 'code', effort: 'low' })).status, 404);
  }
  assert.equal((await store.getProject(id)).effort_trial, undefined);
  const state = await tuningState(store, id);
  assert.deepEqual(state.current.small, before);
  assert.equal('trial' in state, false);
  const row = state.rows.find(r => r.category === 'ui' && r.step === 'execute')!;
  assert.equal(row.key, null);
  assert.equal(row.groups[0].tasks, 1);
  assert.equal(row.groups[0].accepted, 0);
  assert.equal(row.groups[0].fixes, 1);
  assert.equal(row.groups[0].median_tokens, 75);
  assert.deepEqual((await tuningJournal(store, id)).history, []);
});

test('category comparisons freeze two valid settings and stop without changing defaults', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  await reported(store);
  const arms = [claude('opus'), claude('sonnet')];
  const trial = { category: 'ui', step: 'plan', arms, action: 'stopped' };
  const id = 'ibird-react';
  const endpoint = '/api/projects/ibird-react/tuning';
  await writeFile(await store.path('projects', id, 'tuning.json'), JSON.stringify({ history: [{ id: 'old', trial, changes: [] }], remembered: [] }));
  const result = await json(endpoint + '/trial', 'POST', { ...trial, action: 'start' });
  assert.equal(result.status, 404);
  assert.equal((await json(endpoint + '/trial', 'POST', { action: 'start', category: 'ui', step: 'plan', control: arms[0], candidate: arms[1] })).status, 404);
  assert.equal((await json(endpoint + '/trial', 'POST', { action: 'keep' })).status, 404);
  assert.equal((await json(endpoint + '/trial', 'POST', { action: 'stop' })).status, 404);
  assert.equal((await json(endpoint + '/undo', 'POST', { id: 'old' })).status, 409);
  const project = await store.getProject(id);
  assert.equal(project.effort_trial, undefined);
  assert.equal(project.model_rules_by_category, undefined);
  assert.deepEqual((await tuningState(store, id)).history[0].trial, trial);
});

test('guidance dates, cost rationales and duplicate step proposals are validated', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const keys = ['guidance:old', 'guidance:other'];
  assert.equal((await json('/api/tuning/apply', 'POST', { keys })).status, 409);
  assert.equal((await json('/api/tuning/apply', 'POST', { keys: [keys[0], keys[0]] })).status, 400);
  assert.deepEqual((await tuningJournal(store)).history, []);
});
