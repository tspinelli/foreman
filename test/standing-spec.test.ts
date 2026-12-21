import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { planSpec, stageSpecs, recordSpec } from '../src/core/standing-spec.ts';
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
  await planSpec(store, task, { ...draft });
  await recordSpec(store, task);
  const path = await store.path('projects', 'trial', 'specs', 'search.md');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal((await stageSpecs(store, task)).get('search'), '- Match names\n');
  assert.equal(await readFile(join(dir, 'search.md'), 'utf8'), '- Match names\n');
  assert.equal(await readFile(designFile, 'utf8'), '# feature/search\n\nUse a local index.\n- ' + task.id + ': Search by name\n');
  await recordSpec(store, { ...task, feature: undefined, feature_work: { action: 'finish', branch: task.feature } });
  assert.equal(await readFile(path, 'utf8'), '- Match names\n');
  task.feature = undefined;
  const second = { plan_markdown: 'Expand search', done_when: 'Match aliases too', spec: { area: 'search', changes: [{ line: 1, criterion: 1 }] } };
  const next = await store.createTask('trial', { title: 'Aliases', request: 'Expand search' });
  const snapshot = await stageSpecs(store, task);
  const spec = await planSpec(store, next, second, snapshot);
  assert.match(second.plan_markdown, /search\.md:1/);
  await store.updateTask(next.id, current => ({ ...current, spec, state: 'landing', plan: second.plan_markdown + '\n\n## Done when\n\n' + second.done_when }));
  assert.equal((await store.transition(next.id, 'landed')).ok, true);
  await recordSpec(store, { ...task, lane: 'fast' });
  await store.saveProject({ standing_spec: false }, project.id);
  await recordSpec(store, task);
  assert.equal(await readFile(path, 'utf8'), '- Match aliases too\n');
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
  const expected = '- Match names\n- Match tags\n- Match exact aliases\n';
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
  assert.equal(current.get('search'), '- Names\n\n- Calls\n- Tags\n');
  const stale = answer('Songs');
  stale.spec.changes[0].line = 3;
  await recordSpec(store, { ...task, spec: await planSpec(store, task, stale, new Map([['search', '- Names\n\n- Old calls\n']])),
    requirements: [{ text: 'Songs', note: 0 }] });
  assert.equal((await stageSpecs(store, task)).get('search'), '- Names\n\n- Calls\n- Tags\n- Songs\n');
});
