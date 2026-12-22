import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import type { Task } from '../src/core/types.ts';
import { projectContext } from '../src/core/context.ts';
import { seedSpecs, buildSpec, specSummary, planSpec, stageSpecs, recordSpec } from '../src/core/standing-spec.ts';
import { planWithRetry } from '../src/worker/plan-answer.ts';
import { promptFor } from '../src/worker/prompts.ts';

test('landing updates cited requirements and stages only the feature design and specs for planning', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  const task = await store.createTask('trial', { title: 'Search by name', request: 'Support search' });
  task.worktree = repo;
  task.feature = 'feature/search';
  const before = {}, after = {};
  assert.doesNotMatch(await promptFor(store, project, task, 'plan', '', [], before), /standing spec|context\/specs/i);
  const enabled = await store.saveProject({ standing_spec: true }, project.id);
  const first = { plan_markdown: 'Search', done_when: 'Match names', spec: { area: 'search', changes: [], design: 'Use a local index.' } };
  const dir = join(repo, '.foreman', 'context', 'specs');
  const designFile = join(dir, 'feature-design.txt');
  const draft = { ...first, spec: { ...first.spec, design: '- Draft: Use a remote index.' } };
  await planSpec(store, task, draft);
  await stageSpecs(store, task);
  assert.match(await readFile(designFile, 'utf8'), /remote index/);
  first.plan_markdown = draft.plan_markdown;
  task.spec = await planSpec(store, task, first);
  assert.match(first.plan_markdown, /Feature design: Use a local index\./);
  assert.doesNotMatch(first.plan_markdown, /remote index/);
  await stageSpecs(store, task);
  assert.equal(await readFile(designFile, 'utf8'), '# feature/search\n\nUse a local index.\n');
  await planSpec(store, task, { ...draft }); // A competing draft never lands.
  task.requirements = [{ text: 'Match names', note: 0 }, { text: 'Obsolete', note: 0, replacedBy: 'plan' }];
  await store.updateTask(task.id, current => ({ ...current, feature: task.feature, spec: task.spec, requirements: task.requirements, state: 'landing' }));
  assert.equal((await store.transition(task.id, 'landed')).ok, true);
  const afterLanding = { ...draft };
  await planSpec(store, task, afterLanding);
  assert.doesNotMatch(afterLanding.plan_markdown, /^Feature design: .*remote index/m);
  await recordSpec(store, task);
  const path = await store.path('projects', 'trial', 'specs', 'search.md');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal((await stageSpecs(store, task)).get('search'), `- Match names <!-- task: ${task.id} -->\n`);
  assert.equal(await readFile(join(dir, 'search.md'), 'utf8'), `- Match names <!-- task: ${task.id} -->\n`);
  assert.equal(await readFile(designFile, 'utf8'), '# feature/search\n\nUse a local index.\n- ' + task.id + ': Search by name\n');
  await recordSpec(store, { ...task, feature: undefined, feature_work: { action: 'finish', branch: task.feature } });
  assert.equal(await readFile(path, 'utf8'), `- Match names <!-- task: ${task.id} -->\n`);
  task.feature = undefined;
  const second = { plan_markdown: 'Expand search', done_when: 'Match aliases too', spec: { area: 'search', changes: [{ line: 1, criterion: 1 }] } };
  const next = await store.createTask('trial', { title: 'Aliases', request: 'Expand search' });
  const snapshot = await stageSpecs(store, task);
  const spec = await planSpec(store, next, second, snapshot);
  await recordSpec(store, { ...task, id: next.id });
  assert.match(second.plan_markdown, /search\.md:1/);
  await store.updateTask(next.id, current => ({ ...current, spec, state: 'landing', plan: second.plan_markdown + '\n\n## Done when\n\n' + second.done_when }));
  assert.equal((await store.transition(next.id, 'landed')).ok, true);
  await recordSpec(store, { ...task, lane: 'fast' });
  await store.saveProject({ standing_spec: false }, project.id);
  await recordSpec(store, task);
  assert.equal(await readFile(path, 'utf8'), `- Match aliases too <!-- task: ${next.id} -->\n`);
  task.feature = 'feature/search';
  const prompt = await promptFor(store, enabled, task, 'plan', '', [], after);
  assert.match(prompt, /List the files.*Ordinary search skips/);
  assert.match(prompt, /feature-design.txt/);
  assert.doesNotMatch(prompt, /Match aliases too|Use a local index/);
  assert.deepEqual(after, before);
  assert.doesNotMatch(await promptFor(store, enabled, task, 'code'), /context\/specs/);
});

test('feature replay replaces a cited requirement shifted by a base addition between stories', async t => {
  const { store, repo } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const base = await store.createTask('trial', { title: 'Search', request: 'Support search' });
  base.spec = { area: 'search', replacements: {} };
  await recordSpec(store, { ...base, requirements: [{ text: 'Match names', note: 0 }] });
  const feature = 'feature/search';
  const first = await store.createTask('trial', { title: 'Aliases', request: 'Match aliases' });
  const second = await store.createTask('trial', { title: 'Exact aliases', request: 'Match exact aliases' });
  const spec = await planSpec(store, { ...first, feature }, { plan_markdown: 'Search', done_when: first.request,
    spec: { area: 'search', changes: [], design: 'Use a local index.' } });
  await store.updateTask(first.id, task => ({ ...task, feature, spec, requirements: [{ text: first.request, note: 0 }], state: 'landing' }));
  assert.equal((await store.transition(first.id, 'landed')).ok, true);
  const story = { ...second, feature, worktree: repo };
  const revised = await planSpec(store, story, { plan_markdown: 'Search', done_when: second.request,
    spec: { area: 'search', changes: [{ line: 2, criterion: 1 }] } }, await stageSpecs(store, story));
  await recordSpec(store, { ...base, requirements: [{ text: 'Match tags', note: 0 }] });
  await store.updateTask(second.id, task => ({ ...task, feature, spec: revised, requirements: [{ text: second.request, note: 0 }], state: 'landing' }));
  assert.equal((await store.transition(second.id, 'landed')).ok, true);
  const expected = `- Match names <!-- task: ${base.id} -->\n- Match tags <!-- task: ${base.id} -->\n- Match exact aliases <!-- task: ${second.id} -->\n`;
  assert.equal((await stageSpecs(store, story)).get('search'), expected);
  await recordSpec(store, { ...base, feature_work: { action: 'finish', branch: feature } });
  assert.equal(await readFile(await store.path('projects', 'trial', 'specs', 'search.md'), 'utf8'), expected);
});

test('a corrected spec citation preserves concurrent edits and blank line numbers', async t => {
  const { store, repo } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const task = await store.createTask('trial', { title: 'Search', request: 'Search' });
  task.worktree = repo;
  task.spec = { area: 'search', replacements: {} };
  task.requirements = [{ text: 'Names', note: 0 }, { text: 'Aliases', note: 0 }];
  await recordSpec(store, task);
  const snapshot = await stageSpecs(store, task);
  const answer = (text: string) => ({ plan_markdown: 'Search', done_when: text, spec: { area: 'search', changes: [{ line: 2, criterion: 1 }] } });
  const plan = planWithRetry(async extra => {
    if (!extra) return {};
    assert.match(extra, /standing spec area/);
    return answer('Tags');
  }, async () => {}, async value => { task.spec = await planSpec(store, task, value, snapshot); });
  await plan('');
  await recordSpec(store, { ...task, spec: await planSpec(store, task, answer('Names'), snapshot), requirements: [{ text: 'Names', note: 0 }] });
  await recordSpec(store, { ...task, spec: { area: 'search', replacements: {} }, requirements: [{ text: 'Calls', note: 0 }] });
  task.requirements = [{ text: 'Tags', note: 0 }];
  await recordSpec(store, task);
  const current = await stageSpecs(store, task);
  assert.equal(current.get('search'), `- Names <!-- task: ${task.id} -->\n\n- Calls <!-- task: ${task.id} -->\n- Tags <!-- task: ${task.id} -->\n`);
  const stale = answer('Songs');
  stale.spec.changes[0].line = 3;
  await recordSpec(store, { ...task, spec: await planSpec(store, task, stale, new Map([['search', '- Names\n\n- Old calls\n']])),
    requirements: [{ text: 'Songs', note: 0 }] });
  assert.equal((await stageSpecs(store, task)).get('search'), `- Names <!-- task: ${task.id} -->\n\n- Calls <!-- task: ${task.id} -->\n- Tags <!-- task: ${task.id} -->\n- Songs <!-- task: ${task.id} -->\n`);
});

test('building the first spec keeps the newest landed setting and its source', async t => {
  const { store } = await fixture(t);
  const feature = 'feature/snooze';
  const story = 'A snoozed suggestion is removed from the list';
  const direct = 'Snoozed suggestions stay in the list';
  const extra = 'Show the snooze date';
  const ids = [];
  for (const text of [story, direct, 'Finish']) {
    const task = await store.createTask('trial', { title: text, request: text });
    ids.push(task.id);
    await store.updateTask(task.id, current => ({ ...current, state: 'done', landed_commit: 'a'.repeat(40),
      feature: text === story ? feature : undefined, feature_work: text === 'Finish' ? { action: 'finish', branch: feature } : undefined,
      spec: text === direct ? { area: 'suggestions', replacements: {} } : undefined,
      requirements: [{ text, note: 0 }, { text: 'Old wording', note: 0, replacedBy: 1 },
        ...(text === story ? [{ text: extra, note: 0 }] : [])] }));
  }
  await buildSpec(store, 'trial', async (_, _project, lines) => {
    assert.deepEqual(lines.map(line => line.text), [direct, story, extra]);
    return { areas: { suggestions: [1, 2], other: [2] }, superseded: [[2, 1], [2, 3], [3, 99], [1, 2]] };
  }, true);
  const summary = await specSummary(store, 'trial');
  assert.equal(summary.count, 2);
  assert.deepEqual(new Set(summary.areas), new Set([{ name: 'general', lines: 1 }, { name: 'suggestions', lines: 1 }]));
  assert.equal(await readFile(await store.path('projects', 'trial', 'specs', 'general.md'), 'utf8'),
    `- ${extra} <!-- task: ${ids[0]} -->\n`);
  assert.equal(await readFile(await store.path('projects', 'trial', 'specs', 'suggestions.md'), 'utf8'),
    `- ${story} <!-- task: ${ids[0]} -->\n`);
  await store.saveProject({ standing_spec: false }, 'trial');
  await buildSpec(store, 'trial', async () => assert.fail(), true);
  assert.equal((await store.getProject('trial')).standing_spec, false);
});

test('rebuilding drops cancelled, undone, reverted and unlanded tasks', async t => {
  const { store } = await fixture(t);
  const commit = 'a'.repeat(40);
  const tasks: Task[] = [];
  for (const text of ['Cancelled', 'Undone', 'Reverted', 'Undo', 'Unlanded']) {
    const task = await store.createTask('trial', { title: text, request: text });
    tasks.push(await store.updateTask(task.id, current => ({ ...current, state: 'done', landed_commit: commit,
      requirements: [{ text, note: 0 }] })));
  }
  await buildSpec(store, 'trial', async () => ({ areas: { search: [1, 2, 3, 4, 5] }, superseded: [] }), true);
  assert.equal((await specSummary(store, 'trial')).count, 5);
  await store.updateTask(tasks[0].id, task => ({ ...task, state: 'cancelled' }));
  await store.updateTask(tasks[1].id, task => ({ ...task, undone: { by: tasks[3].id, commit } }));
  await store.updateTask(tasks[3].id, task => ({ ...task, reverts: { task: tasks[2].id, commit } }));
  await store.updateTask(tasks[4].id, task => ({ ...task, landed_commit: undefined }));
  await buildSpec(store, 'trial', async () => assert.fail());
  assert.deepEqual((await specSummary(store, 'trial')).areas, []);
  assert.equal((await specSummary(store, 'trial')).count, 0);
});

test('standing specs default on for new projects and the one-time pass only enables the three selected projects', async t => {
  const { store, repo } = await fixture(t);
  assert.equal((await store.saveProject({ name: 'New', repo, base: 'main' })).standing_spec, true);
  const trial = await store.getProject('trial');
  const selected = ['foreman', 'db-manager', 'ibird-react'];
  for (const id of selected) await store.writeProject({ ...trial, id, standing_spec: false });
  await seedSpecs(store, async () => assert.fail());
  for (const id of selected) assert.equal((await store.getProject(id)).standing_spec, true);
  assert.equal((await store.getProject('trial')).standing_spec, trial.standing_spec);
  await store.saveProject({ standing_spec: false }, 'foreman');
  await seedSpecs(store, async () => assert.fail());
  assert.equal((await store.getProject('foreman')).standing_spec, false);
});

test('one classification per project reports a failed seed in Context and continues to the next project', async t => {
  const { store } = await fixture(t);
  const projects = ['foreman', 'db-manager', 'ibird-react'];
  const trial = await store.getProject('trial');
  for (const id of projects) await store.writeProject({ ...trial, id });
  for (const id of projects) {
    const task = await store.createTask(id, { title: 'Usage', request: 'Show usage' });
    await store.updateTask(task.id, current => ({ ...current, state: 'done', landed_commit: 'a'.repeat(40),
      plan: '## Done when\n- Cache hit rates appear\n- Runs per day appear' }));
  }
  const calls: string[] = [];
  for (let pass = 0; pass < 2; pass++) await seedSpecs(store, async (_, project) => {
    calls.push(project);
    if (project === 'db-manager') throw new Error('Unavailable');
    return { areas: { usage: [1, 2] }, superseded: [] };
  });
  assert.deepEqual(calls, projects);
  assert.equal((await projectContext(store, 'db-manager')).standing_spec.failed, true);
  assert.deepEqual((await specSummary(store, 'ibird-react')).areas, [{ name: 'usage', lines: 2 }]);
});
