import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Project, Settings } from '../src/core/types.ts';
import { modelRule, reviewRule } from '../src/worker/config.ts';
import { modelCatalog } from '../src/core/models.ts';
import { usageInsights } from '../src/server/insights.ts';
import { AutoTuning, reviewTuning, tuningJournal, tuningState } from '../src/server/tuning.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { summary } from '../src/server/summary.ts';
import { fixture } from './server-fixture.ts';
import { suggestionHtml } from '../src/ui/insights.js';

const claude = (model: string) => ({ agent: 'claude' as const, model });
const codex = (model: string) => ({ agent: 'codex' as const, model });
test('model hints require enough comparable successful runs and remain advice only', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('ibird-react', { title: 'Model comparison', request: 'A task.' });
  for (let run = 1; run <= 20; run++) {
    const started = new Date(Date.now() - (21 - run) * 1000).toISOString();
    await store.recordRun(task.id, { run, agent: 'claude', model: run <= 10 ? 'sonnet' : 'opus', step: 'chat', chat_step: 'code', started, ended: started, exit: run === 1 ? 1 : 0, tokens: { input: 100, output: 10, cached: 50 }, commits: [], session_id: '' });
  }
  const usage = await store.readUsage(), settings = await store.readSettings();
  const hints = async () => (await usageInsights(store)).suggestions.filter(s => s.hint);
  const found = await hints();
  assert.equal(found.length, 1);
  assert.equal(found[0].title, 'Try sonnet for code');
  assert.match(found[0].why, /10 runs at 90% success vs 10 runs at 100%/);
  assert.equal(found[0].apply, undefined);
  assert.equal(found[0].action, undefined);
  const html = suggestionHtml(found[0], 0, {}, '', true);
  assert.match(html, /<p class="hint">/);
  assert.doesNotMatch(html, /<button|<a\s/);
  const project = await store.getProject(task.project);
  await store.writeProject({ ...project, auto_tune: true });
  await new AutoTuning(store).tick();
  assert.deepEqual((await tuningJournal(store, task.project)).history, []);
  assert.deepEqual(await store.readSettings(), settings);
  const replace = async (rows: typeof usage) => writeFile(await store.path('usage.jsonl'), rows.map(u => JSON.stringify(u)).join('\n') + '\n');
  await replace(usage.filter(u => u.model !== 'sonnet' || u.run <= 4));
  assert.deepEqual(await hints(), []);
  await replace(usage.map(u => u.run === 2 ? { ...u, exit: 1 } : u));
  assert.deepEqual(await hints(), []);
  await replace(usage.map(u => u.model === 'opus' ? { ...u, agent: 'codex' as const } : u));
  assert.deepEqual(await hints(), []);
  await replace(usage);
  await store.appendEvent(task.id, { t: usage.find(u => u.run === 2)!.started, type: 'check-failed', text: 'Check failed.', data: { gate: 'tests' } });
  assert.deepEqual(await hints(), []);
});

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
  const { store } = await fixture(t), project = await store.getProject('ibird-react');
  const task = await store.createTask(project.id, { title: 'Independent review', request: 'The original request' });
  const prompt = await promptFor(store, { ...project, repo: store.root, rules: 'PROJECT_RULE' }, { ...task, plan: 'The approved plan', result: 'AUTHOR_REASONING', owner_notes: 'OLD_DISCUSSION' }, 'review', 'The patch', [], {}, 'fresh-session');
  for (const text of ['The original request', 'The approved plan', 'The patch', 'PROJECT_RULE', 'Foreman owns preparation and builds.', 'Assume this change is wrong until the diff proves otherwise.']) assert.ok(prompt.includes(text));
  assert.doesNotMatch(prompt, /AUTHOR_REASONING|OLD_DISCUSSION/);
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
      ...(cost === undefined ? {} : { usage: { total_cost_usd: cost, num_turns: turns, session_id: '', usage: { input_tokens: 100, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {} } }) });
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

test('project rule Apply/Undo restores inheritance, persists history and prevents automatic reapplication', async t => {
  const { store, json, dir } = await fixture(t);
  const task = await evidence(store), endpoint = '/api/projects/ibird-react/tuning';
  const original = await store.readSettings();
  const suggestion = (await usageInsights(store)).suggestions.find(s => s.apply)!;
  assert.equal(suggestion.project, 'ibird-react');
  assert.match(suggestion.why, /Planning on small tasks: 2 runs on opus used 1,200 new tokens; switch to sonnet\. Review on small tasks: 1 runs on opus used 600 new tokens; switch to sonnet\./);
  assert.deepEqual(suggestion.apply!.changes, ['plan', 'review'].map(step => ({ scope: 'small', step, from: claude('opus'), to: claude('sonnet') })));
  assert.equal((await json(endpoint)).data.auto, false);
  const applied = await json(endpoint + '/apply', 'POST', { key: suggestion.apply!.key });
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.data.applied.changes.map((c: any) => c.before), ['inherited', 'inherited']);
  assert.equal(applied.data.applied.source, 'rules'); assert.equal(applied.data.applied.by, 'you');
  assert.equal(applied.data.current.small.plan.source, 'project');
  assert.equal((await usageInsights(store)).suggestions.find(s => s.project), undefined);
  assert.deepEqual((await store.getTask(task.id)), task);
  assert.deepEqual(await store.readSettings(), original);
  assert.ok((await summary(store)).tuning.some(line => /was opus/.test(line)));
  const undone = await json(endpoint + '/undo', 'POST', { id: applied.data.applied.id });
  assert.equal(undone.status, 200); assert.ok(undone.data.history[0].undone);
  assert.deepEqual((await store.getProject('ibird-react')).model_rules_small, {});
  assert.equal(undone.data.current.small.plan.source, 'global');
  assert.equal((await json(endpoint, 'PUT', { auto: true })).status, 200);
  const checker = new AutoTuning(store); await checker.tick();
  // A new checker simulates a restart: persisted checked time and remembered keys both survive.
  await new AutoTuning(store).tick(new Date(Date.now() + 3600001));
  assert.equal((await tuningJournal(store, 'ibird-react')).history.length, 1);
  assert.deepEqual((await store.getProject('ibird-react')).model_rules_small, {});
  assert.ok(JSON.parse(await readFile(join(dir, 'projects/ibird-react/tuning.json'), 'utf8')).remembered.includes(suggestion.apply!.key));
  assert.equal((await json(endpoint + '/apply', 'POST', { changes: [{ scope: 'small', step: 'execute', from: codex('gpt-6.1-sol'), to: claude('sonnet') }] })).status, 400);
  const grouped = await json(endpoint + '/apply', 'POST', { changes: [
    { scope: 'all', step: 'plan', from: claude('opus'), to: claude('sonnet') },
    { scope: 'small', step: 'plan', from: claude('opus'), to: claude('haiku') },
  ] });
  assert.equal(grouped.status, 200);
  assert.equal(grouped.data.current.general.plan.model, 'sonnet');
  assert.equal(grouped.data.current.small.plan.model, 'haiku');
  assert.equal((await json(endpoint + '/undo', 'POST', { id: grouped.data.applied.id })).status, 200);
  assert.equal((await tuningState(store, task.project)).current.small.plan.model, 'opus');
});

test('lighter-model evidence counts only the step, agent and model that Apply changes', async t => {
  const { store } = await fixture(t);
  const task = await evidence(store);
  const project = await store.getProject(task.project);
  // Review shares the coding agent, so only planning can change.
  await store.writeProject({ ...project, model_rules_small: { execute: claude('opus') } });
  for (const [index, rule] of [codex('opus'), claude('opus-other')].entries()) {
    const started = new Date(Date.now() - 1000).toISOString();
    await store.recordRun(task.id, { run: index + 4, ...rule, step: 'plan', started, ended: started, exit: 0,
      tokens: { input: 1000, output: 100, cached: 500 }, commits: [], session_id: '' });
  }
  const suggestion = (await usageInsights(store)).suggestions.find(s => s.apply)!;
  assert.deepEqual(suggestion.apply!.changes, [{ scope: 'small', step: 'plan', from: claude('opus'), to: claude('sonnet') }]);
  assert.equal(suggestion.why, "Planning on small tasks: 2 runs on opus used 1,200 new tokens; switch to sonnet. Together 40% of this project's new tokens in the period.");
  assert.match(suggestion.saving_estimate!, /^1,200 tokens could move/);
  const usage = (await store.readUsage()).filter(u => u.step !== 'plan' || u.agent !== 'claude' || u.model !== 'opus');
  await writeFile(await store.path('usage.jsonl'), usage.map(u => JSON.stringify(u)).join('\n') + '\n');
  assert.equal((await usageInsights(store)).suggestions.find(s => s.apply), undefined);
});

test('auto mode applies only rule proposals once, lists them in summaries, and validates project/global changes', async t => {
  const { store, json } = await fixture(t); await evidence(store);
  const p = await store.getProject('ibird-react'); p.auto_tune = true; await store.writeProject(p);
  await new AutoTuning(store).tick();
  const journal = await tuningJournal(store, p.id);
  assert.equal(journal.history.length, 1); assert.equal(journal.history[0].by, 'auto');
  assert.equal(journal.history[0].source, 'rules');
  assert.match((await summary(store)).tuning[0], /iBird React: planning on small tasks now uses sonnet \(was opus\)/);
  assert.deepEqual((await summary(store)).tuning_changes[0], { project: p.id, text: 'planning on small tasks now uses sonnet (was opus)' });
  await new AutoTuning(store).tick(); assert.equal((await tuningJournal(store, p.id)).history.length, 1);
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
  assert.equal(save.status, 200); assert.equal(save.data.project.auto_tune, false);
  assert.equal(save.data.project.model_rules_small.review, undefined);
  assert.equal((await json('/api/projects/' + p.id, 'PUT', { model_rules: { execute: { agent: 'other', model: '' } } })).status, 400);
});

test('agent review is one read-only turn, accounts usage and drops invalid models and conflicting reviewers', async t => {
  const { store, json } = await fixture(t); await evidence(store);
  let calls = 0;
  const result = await reviewTuning(store, 'ibird-react', async options => {
    calls++; assert.equal(options.readonly, true); assert.match(options.prompt, /by_size/); assert.match(options.prompt, /fix_rounds/); assert.match(options.prompt, /cached_share/);
    assert.equal(options.model, 'opus');
    return { exit: 0, parser: { final: JSON.stringify({ proposals: [
      { scope: 'small', step: 'plan', agent: 'claude', model: 'sonnet', why: 'Lighter for small plans.' },
      { scope: 'small', step: 'review', agent: 'claude', model: 'invalid-model', why: 'Unknown.' },
      { scope: 'all', step: 'review', agent: 'codex', model: 'gpt-6.1-sol', why: 'Same as coder.' },
      { scope: 'small', step: 'check', agent: 'claude', model: 'sonnet', why: 'Bad step.' },
    ], notes: 'Review small plans first.' }), tokens: { input: 10, output: 2, cached: 1 }, sessionId: 'test' } } as any;
  });
  assert.equal(calls, 1); assert.equal(result.proposals.length, 1); assert.match(result.notes, /small plans/);
  assert.equal(result.proposals[0].apply!.changes[0].to.model, 'sonnet');
  assert.deepEqual((await store.getProject('ibird-react')).model_rules_small, undefined);
  assert.equal((await store.readUsage()).filter(u => u.task === 'tuning:ibird-react').length, 1);
  const endpoint = '/api/projects/ibird-react/tuning';
  const applied = await json(endpoint + '/apply', 'POST', { changes: result.proposals[0].apply!.changes });
  assert.equal(applied.status, 200); assert.equal(applied.data.applied.source, 'agent');
  assert.equal((await json(endpoint + '/undo', 'POST', { id: applied.data.applied.id })).status, 200);
  await json(endpoint, 'PUT', { auto: true }); await new AutoTuning(store).tick();
  // The un-undone review target can apply; the agent-originated undone plan target cannot.
  assert.equal((await store.getProject('ibird-react')).model_rules_small?.plan, undefined);
  assert.equal((await store.getProject('ibird-react')).model_rules_small?.review?.model, 'sonnet');
});

test('agent settings review accepts JSON wrapped in prose and a code fence', async t => {
  const { store } = await fixture(t); await evidence(store);
  const result = await reviewTuning(store, 'ibird-react', async () => ({
    exit: 0, parser: { final: 'Here is my review:\n```json\n{"proposals":[],"notes":"ok"}\n```\nNo changes needed.', tokens: { input: 10, output: 2, cached: 1 }, sessionId: 'test' },
  } as any));
  assert.deepEqual(result.proposals, []);
  assert.equal(result.notes, 'ok');
});

test('Codex lighter proposals use the catalog everyday model; prompts keep rules before task text', async t => {
  const { store } = await fixture(t);
  const task = await evidence(store), p = await store.getProject('ibird-react');
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, model_rules: { plan: codex('gpt-6-astra'), execute: codex('gpt-6.1-sol'), review: claude('opus') } });
  for (let run = 4; run <= 6; run++) {
    const started = new Date(Date.now() - run * 1000).toISOString();
    await store.recordRun(task.id, { run, agent: 'codex', model: 'gpt-6-astra', step: 'plan', started, ended: started, exit: 0, tokens: { input: 1000, output: 100, cached: 500 }, commits: [], session_id: '' });
  }
  const change = (await usageInsights(store)).suggestions.find(s => s.apply)?.apply?.changes.find(c => c.step === 'plan');
  assert.deepEqual(change?.to, codex('gpt-6.1-sol'));
  // No offered everyday model means advice only for this step.
  await writeFile(await store.path('models.json'), JSON.stringify({ agents: { codex: [{ id: 'gpt-6-astra', name: 'Astra', about: 'Strong.' }] } }));
  assert.ok(!(await usageInsights(store)).suggestions.flatMap(s => s.apply?.changes ?? []).some(c => c.step === 'plan'));
  p.repo = store.root; p.rules = 'FIXED_RULE_TEXT';
  for (const step of ['plan', 'code', 'fix'] as const) {
    const prompt = await promptFor(store, p, task, step);
    assert.ok(prompt.indexOf('FIXED_RULE_TEXT') < prompt.indexOf('Title:'));
    assert.ok(prompt.indexOf('Boundaries:') < prompt.indexOf('Project rules:'));
    assert.ok(prompt.includes('Request:\nA task.'));
  }
});

test('rule keys bind the shown period and models; dismissal and reviewer fallback remain consistent', async t => {
  const { store, json } = await fixture(t); const task = await evidence(store);
  const endpoint = '/api/projects/ibird-react/tuning';
  // Only a 30-day view has enough evidence after the receipts age out of 14 days.
  const usage = await store.readUsage();
  await writeFile(await store.path('usage.jsonl'), usage.map(u => JSON.stringify({ ...u, started: new Date(Date.now() - 20 * 86400000).toISOString(), ended: new Date(Date.now() - 20 * 86400000).toISOString() })).join('\n') + '\n');
  assert.ok(!(await usageInsights(store)).suggestions.some(s => s.apply));
  const shown = (await usageInsights(store, { days: '30' })).suggestions.find(s => s.apply)!;
  assert.equal((await json(endpoint + '/apply', 'POST', { key: shown.apply!.key })).status, 200);
  const state = await tuningState(store, task.project);
  await json(endpoint + '/undo', 'POST', { id: state.history[0].id });
  // A model change changes the key, so the stale card cannot apply a newly computed change.
  const p = await store.getProject(task.project); p.model_rules = { plan: claude('sonnet') }; await store.writeProject(p);
  assert.equal((await json(endpoint + '/apply', 'POST', { key: shown.apply!.key })).status, 409);
  p.model_rules = { execute: claude('sonnet'), review: claude('opus') }; await store.writeProject(p);
  const fallback = (await usageInsights(store, { days: '30' })).suggestions.find(s => s.apply)!;
  assert.deepEqual(fallback.apply!.changes.map(c => c.step), ['plan']);
  assert.equal((await json(endpoint + '/apply', 'POST', { key: fallback.apply!.key })).status, 200);
  await json(endpoint + '/undo', 'POST', { id: (await tuningState(store, task.project)).history.at(-1)!.id });
  const dismissed = (await usageInsights(store, { days: '30' })).suggestions.find(s => s.apply)!;
  assert.equal((await json(endpoint + '/dismiss', 'POST', { key: dismissed.apply!.key })).status, 200);
  assert.ok(!(await usageInsights(store, { days: '0' })).suggestions.some(s => s.apply));
  assert.ok((await tuningJournal(store, task.project)).remembered.includes(dismissed.apply!.key));
});


test('a failed history write restores project settings instead of leaving an unrecorded Apply', async t => {
  const { store, json } = await fixture(t); await evidence(store);
  const before = await store.getProject('ibird-react'), write = store.writeProject.bind(store);
  const historyPath = await store.path('projects', before.id, 'tuning.json');
  const suggestion = (await usageInsights(store)).suggestions.find(s => s.apply)!;
  let fail = true;
  t.mock.method(store, 'writeProject', async project => {
    const saved = await write(project);
    if (fail) { fail = false; await mkdir(historyPath); }
    return saved;
  });
  assert.equal((await json('/api/projects/ibird-react/tuning/apply', 'POST', { key: suggestion.apply!.key })).status, 500);
  assert.deepEqual(await store.getProject(before.id), before);
  await rm(historyPath, { recursive: true });
  assert.deepEqual((await tuningJournal(store, before.id)).history, []);
});

test('small-task trials retain sparse evidence, count all runs, and revert worse outcomes hourly', async t => {
  const { store, json } = await fixture(t);
  const id = 'ibird-react', endpoint = '/api/projects/' + id + '/tuning/trial';
  const rule = (await tuningState(store, id)).current.small.execute;
  async function finishTasks(trial: boolean) {
    for (let i = 0; i < 5; i++) {
      const task = await store.createTask(id, { title: 'Small edit', request: 'Update the footer.' });
      await store.updateTask(task.id, task => ({ ...task, size: 'small', state: 'done' }));
      for (let run = 1; run <= (trial ? 3 : 1); run++) {
        const at = new Date().toISOString();
        if (run > 1) await store.appendEvent(task.id, { t: at, type: run === 2 ? 'retried' : 'check-failed', text: 'Another pass', data: {} });
        await store.recordRun(task.id, { run, agent: rule.agent, model: rule.model, step: 'code', started: at, ended: at, exit: 0,
          effort_requested: trial ? 'low' : 'high', effort_source: trial ? 'trial' : 'owner',
          tokens: { input: 20, cached: 5, output: 10 }, commits: [], session_id: '' });
      }
    }
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  await finishTasks(false);
  t.mock.timers.tick(1000);
  const start = await json(endpoint, 'POST', { action: 'start', step: 'code', effort: 'low' });
  assert.equal(start.status, 200);
  const started = start.data.trial.started;
  const tick = new AutoTuning(store);
  await tick.tick(new Date(started));
  assert.equal((await tuningState(store, id)).trial?.evaluation.verdict, 'not-enough');
  assert.equal((await json(endpoint, 'POST', { action: 'keep' })).status, 409);
  await finishTasks(true);
  const evaluation = (await tuningState(store, id)).trial!.evaluation;
  assert.deepEqual(evaluation.trial, { tasks: 5, enough: true, accepted: 0, fixes: 1, median_tokens: 75 });
  assert.deepEqual(evaluation.normal, { tasks: 5, enough: true, accepted: 1, fixes: 0, median_tokens: 25 });
  await tick.tick(new Date(Date.parse(started) + 3600000));
  assert.equal((await store.getProject(id)).effort_trial, undefined);
  const entry = (await tuningJournal(store, id)).history.at(-1);
  assert.equal(entry?.trial?.action, 'reverted');
  assert.equal(entry?.by, 'auto');
});
