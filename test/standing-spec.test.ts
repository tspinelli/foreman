import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import type { Task } from '../src/core/types.ts';
import { projectContext } from '../src/core/context.ts';
import { seedSpecs, buildSpec, specSummary, planSpec, stageSpecs, recordSpec, captureCodeSpec, confirmSpec } from '../src/core/standing-spec.ts';
import { planWithRetry, specPlanningRetry } from '../src/worker/plan-answer.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { codeGates } from '../src/worker/landing.ts';
import { batchSpecs } from '../src/worker/team.ts';
import { batchPlan } from '../src/core/validation.ts';

const proposal = (added: string[] = [], changed: { line: number; text: string }[] = [], removed: number[] = []) =>
  ({ area: 'search', added, changed, removed });
const answer = (spec: object) => ({ plan_markdown: '## Steps\n\n1. Update search.', done_when: 'Run tests.', spec });
const commit = 'a'.repeat(40);

test('the first feature story accepts a design beside the standing spec', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Search by name', request: 'Support search' });
  const design = 'Use a local index.';
  const plan = { ...answer(proposal()), design };
  const spec = await planSpec(store, { ...task, feature: 'feature/search' }, plan);
  assert.equal(spec?.design, design);
  assert.match(plan.plan_markdown, /Feature design: Use a local index\./);
});

test('landing updates cited requirements and stages only the feature design and specs for planning', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  const task = await store.createTask('trial', { title: 'Search by name', request: 'Support search' });
  task.worktree = repo;
  task.feature = 'feature/search';
  const before = {}, after = {};
  assert.doesNotMatch(await promptFor(store, project, task, 'plan', '', [], before), /standing spec|context\/specs/i);
  const enabled = await store.saveProject({ standing_spec: true }, project.id);
  const line = 'Search finds matching names.';
  const first = answer({ ...proposal([line]), design: 'Use a local index.' });
  const dir = join(repo, '.foreman', 'context', 'specs');
  const designFile = join(dir, 'feature-design.txt');
  const draft = answer({ ...first.spec, design: '- Draft: Use a remote index.' });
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
  task.requirements = [{ text: 'Run tests.', note: 0 }, { text: 'Update Search.ts.', note: 0 }];
  await store.updateTask(task.id, current => ({ ...current, feature: task.feature, spec: task.spec, requirements: task.requirements, state: 'landing', landed_commit: commit }));
  assert.equal((await store.transition(task.id, 'landed')).ok, true);
  const afterLanding = { ...draft };
  await planSpec(store, task, afterLanding);
  assert.doesNotMatch(afterLanding.plan_markdown, /^Feature design: .*remote index/m);
  const path = await store.path('projects', 'trial', 'specs', 'search.md');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal((await stageSpecs(store, task)).get('search'), `- ${line} <!-- task: ${task.id} -->\n`);
  assert.equal(await readFile(join(dir, 'search.md'), 'utf8'), `- ${line} <!-- task: ${task.id} -->\n`);
  assert.equal(await readFile(designFile, 'utf8'), '# feature/search\n\nUse a local index.\n- ' + task.id + ': Search by name\n');
  const finish = await store.createTask('trial', { title: 'Finish search', request: 'Finish feature' });
  await store.updateTask(finish.id, current => ({ ...current, state: 'landing', landed_commit: commit,
    feature_work: { action: 'finish', branch: task.feature! } }));
  assert.ok((await store.transition(finish.id, 'landed')).ok);
  assert.equal(await readFile(path, 'utf8'), `- ${line} <!-- task: ${task.id} -->\n`);
  task.feature = undefined;
  const replacement = 'Search finds names and aliases.';
  const second = answer(proposal([], [{ line: 1, text: replacement }]));
  const next = await store.createTask('trial', { title: 'Aliases', request: 'Expand search' });
  const snapshot = await stageSpecs(store, task);
  const spec = await planSpec(store, next, second, snapshot);
  assert.match(second.plan_markdown, /What will behave differently[\s\S]*Changed\. Search finds matching names\. → Search finds names and aliases\.[\s\S]*## Steps/);
  assert.equal(first.plan_markdown.match(/## What will behave differently/g)?.length, 1);
  await store.updateTask(next.id, current => ({ ...current, spec, state: 'landing', landed_commit: commit, plan: second.plan_markdown + '\n\n## Done when\n\n' + second.done_when }));
  assert.equal((await store.transition(next.id, 'landed')).ok, true);
  const expected = `- ${replacement} <!-- task: ${next.id} -->\n`;
  assert.equal(await readFile(path, 'utf8'), expected);
  await buildSpec(store, 'trial', async () => assert.fail('Recorded behaviour needs no classification.'));
  assert.equal(await readFile(path, 'utf8'), expected);
  task.feature = 'feature/search';
  const prompt = await promptFor(store, enabled, task, 'plan', '', [], after);
  assert.match(prompt, /List the files.*Ordinary search skips/);
  assert.match(prompt, /feature-design.txt/);
  assert.doesNotMatch(prompt, /Search finds names and aliases|Use a local index/);
  assert.deepEqual(after, before);
  assert.match(await promptFor(store, enabled, task, 'code'), /context\/specs/);
  await store.saveProject({ standing_spec: false }, project.id);
  await recordSpec(store, { ...next, spec: await planSpec(store, next, answer(proposal(['Search finds nicknames.']))) });
  assert.equal(await readFile(path, 'utf8'), expected);
});

test('feature replay replaces a cited requirement shifted by a base addition between stories', async t => {
  const { store, repo } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const base = await store.createTask('trial', { title: 'Search', request: 'Support search' });
  base.spec = await planSpec(store, base, answer(proposal(['Search finds names.'])));
  await recordSpec(store, base);
  const feature = 'feature/search';
  const first = await store.createTask('trial', { title: 'Aliases', request: 'Match aliases' });
  const second = await store.createTask('trial', { title: 'Exact aliases', request: 'Match exact aliases' });
  const spec = await planSpec(store, { ...first, feature }, answer({ ...proposal(['Search finds aliases.']), design: 'Use a local index.' }));
  await store.updateTask(first.id, task => ({ ...task, feature, spec, state: 'landing' }));
  assert.equal((await store.transition(first.id, 'landed')).ok, true);
  const story = { ...second, feature, worktree: repo };
  const revised = await planSpec(store, story, answer(proposal([], [{ line: 2, text: 'Search matches exact aliases.' }])), await stageSpecs(store, story));
  await recordSpec(store, { ...base, spec: await planSpec(store, base, answer(proposal(['Search finds tags.']))) });
  await store.updateTask(second.id, task => ({ ...task, feature, spec: revised, state: 'landing' }));
  assert.equal((await store.transition(second.id, 'landed')).ok, true);
  const expected = `- Search finds names. <!-- task: ${base.id} -->\n- Search finds tags. <!-- task: ${base.id} -->\n- Search matches exact aliases. <!-- task: ${second.id} -->\n`;
  assert.equal((await stageSpecs(store, story)).get('search'), expected);
  await recordSpec(store, { ...base, feature_work: { action: 'finish', branch: feature } });
  assert.equal(await readFile(await store.path('projects', 'trial', 'specs', 'search.md'), 'utf8'), expected);
});

test('a corrected spec citation preserves concurrent edits and blank line numbers', async t => {
  const { store, repo } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const task = await store.createTask('trial', { title: 'Search', request: 'Search' });
  task.worktree = repo;
  const land = async (story: Task, spec: Task['spec']) => {
    await store.updateTask(story.id, current => ({ ...current, spec, state: 'landing', landed_commit: commit }));
    const landed = await store.transition(story.id, 'landed');
    assert.ok(landed.ok);
    return landed.task;
  };
  await land(task, await planSpec(store, task, answer(proposal(['Search finds names.', 'Search finds aliases.', 'Search finds nicknames.']))));
  const snapshot = await stageSpecs(store, task);
  const concurrent = await store.createTask('trial', { title: 'Change filters', request: 'Change search filters' });
  await land(concurrent, await planSpec(store, concurrent, answer(proposal([], [{ line: 3, text: 'Search finds calls.' }], [2])), snapshot));
  const intermediate = `- Search finds names. <!-- task: ${task.id} -->\n\n- Search finds calls. <!-- task: ${concurrent.id} -->\n`;
  assert.equal((await stageSpecs(store, task)).get('search'), intermediate);

  const staleTask = await store.createTask('trial', { title: 'Search tags and songs', request: 'Expand search' });
  const corrected = proposal([], [{ line: 2, text: 'Search finds tags.' }, { line: 3, text: 'Search finds songs.' }]);
  const stale = await specPlanningRetry(async () => {})('', async (extra, correction) => {
    if (!correction) return answer({ ...corrected, area: 'INVALID' });
    assert.match(extra, /standing spec area/);
    return answer(corrected);
  }, (value, omit) => planSpec(store, staleTask, value, snapshot, omit));
  const landed = await land(staleTask, stale);
  assert.deepEqual(landed.spec_landed?.changed.map(item => item.text), ['Search finds tags.', 'Search finds songs.']);
  const expected = intermediate + `- Search finds tags. <!-- task: ${staleTask.id} -->\n- Search finds songs. <!-- task: ${staleTask.id} -->\n`;
  assert.equal((await stageSpecs(store, task)).get('search'), expected);
  await buildSpec(store, 'trial', async () => assert.fail('Recorded behaviour needs no classification.'));
  assert.equal((await stageSpecs(store, task)).get('search'), expected);
});

test('a replacement appears once and a contradicted legacy line stays removed after reclassification', async t => {
  const { store, repo } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const legacy = await store.createTask('trial', { title: 'Original search', request: 'Set up search' });
  const old = ['Search matches exact names.', 'Search hides partial matches.', 'Search sorts results by relevance.'];
  await store.updateTask(legacy.id, task => ({ ...task, state: 'done', landed_commit: commit, requirements: old.map(text => ({ text, note: 0 })) }));
  await buildSpec(store, 'trial', async () => ({ areas: { search: [1, 2, 3] }, superseded: [] }));
  const task = { ...await store.createTask('trial', { title: 'Partial search', request: 'Support partial matches' }), worktree: repo };
  const snapshot = await stageSpecs(store, task);
  const replacement = 'Search finds partial names.';
  await assert.rejects(planSpec(store, task, answer(proposal(['Search  matches exact names.'])), snapshot), /wording already appears/);
  const change = answer(proposal(['Search  finds partial names.'], [{ line: 1, text: replacement }], [2]));
  const spec = await planSpec(store, task, change, snapshot, true);
  assert.deepEqual(spec?.behaviour?.added, []);
  assert.match(change.plan_markdown, /wording already appears/);

  await store.updateTask(task.id, current => ({ ...current, spec, state: 'landing', landed_commit: commit }));
  const landed = await store.transition(task.id, 'landed');
  assert.ok(landed.ok);
  assert.equal((await stageSpecs(store, task)).get('search'), `- ${replacement} <!-- task: ${task.id} -->\n\n- ${old[2]} <!-- task: ${legacy.id} -->\n`);
  await buildSpec(store, 'trial', async (_, _project, lines) => {
    assert.deepEqual(lines.map(line => line.text), old);
    return { areas: { 'legacy-search': [1, 2, 3] }, superseded: [] };
  });
  const rebuilt = await stageSpecs(store, task);
  assert.equal(rebuilt.get('search'), `- ${replacement} <!-- task: ${task.id} -->\n`);
  assert.equal(rebuilt.get('legacy-search'), `\n\n- ${old[2]} <!-- task: ${legacy.id} -->\n`);
});

test('spec lines get a separate correction after the general retry and only valid behaviour lands', async t => {
  const { store } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const task = await store.createTask('trial', { title: 'Report', request: 'Show reporting' });
  const product = 'A research report is saved in project notes.';
  const valid = [product, 'Run history shows completed tasks.', 'Test results show which checks pass.'];
  const bad = [
    'Search uses Search.ts.', 'Search ' + 'a'.repeat(200) + '.', 'Run the unit tests.', 'Search finds names. Search finds tags.',
    'Take screenshots.', 'All unit tests pass.', 'Search calls findBird(query).', 'Search finds names. 2 results appear.',
    'Run unit tests.', 'Run npm test.', 'Test results must pass.',
  ];
  const reasons: string[] = [];
  let attempts = 0;
  const plan = planWithRetry(async extra => {
    attempts++;
    if (attempts === 1) throw new Error('The planner returned invalid file areas.');
    if (attempts === 3) {
      assert.match(extra, /file names.*200 characters.*instructions.*one complete sentence/);
      assert.match(extra, /Take screenshots.*instructions.*All unit tests pass.*instructions.*findBird\(query\).*function names.*2 results appear.*one complete sentence/);
      assert.match(extra, /Run unit tests.*instructions.*Run npm test.*instructions.*Test results must pass.*instructions/);
      return { spec: proposal([product]) }; // A malformed correction must leave the original plan usable.
    }
    return { ...answer(proposal([...bad, ...valid])), size: 'small', steps: ['code'], outcome: 'code' };
  }, async reason => { reasons.push(reason); });
  const retrySpec = specPlanningRetry(async reason => { reasons.push(reason); });
  const spec = await retrySpec('', (extra, correction) => plan(extra, undefined, correction), async (value, omit) => {
    const checked = await planSpec(store, task, value, undefined, omit);
    assert.match(value.plan_markdown, /What will behave differently/);
    return checked;
  });
  assert.equal(attempts, 3);
  assert.equal(reasons.length, 2);
  assert.deepEqual(spec?.behaviour?.added, valid);
  await store.updateTask(task.id, current => ({ ...current, state: 'landing', spec, landed_commit: commit }));
  const landed = await store.transition(task.id, 'landed');
  assert.ok(landed.ok);
  assert.match(landed.task.result, /Search\.ts.*file names/);
  await buildSpec(store, 'trial', async () => assert.fail('New behaviour needs no classification.'));
  const summary = await specSummary(store, 'trial', 'read');
  assert.deepEqual(summary.areas[0].requirements?.map((item: { text: string }) => item.text), valid);
});

test('batch spec correction gives every invalid item its reason in one prompt', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Search batch', request: 'Plan changes' });
  const items = ['trial-0002', 'trial-0003'];
  function batch(first: string, second: string) {
    return { order: items, items: [first, second].map((text, index) => ({
      ...answer(proposal([text])), task: items[index], size: 'small', steps: ['code'], files: [], after: [],
    })) };
  }
  let attempts = 0;
  const result = await specPlanningRetry(async () => {})('', async (prompt, correction) => {
    attempts++;
    if (correction) {
      assert.match(prompt, /trial-0002.*Search\.ts.*file names/);
      assert.match(prompt, /trial-0003.*Take screenshots.*instructions/);
    }
    const value = correction ? batch('Search finds names.', 'Search finds tags.') : batch('Search uses Search.ts.', 'Take screenshots.');
    return { value, planned: batchPlan(value, items) };
  }, ({ value, planned }, omit) => batchSpecs(store, task, value, planned, undefined, omit));
  assert.equal(attempts, 2);
  assert.deepEqual(result.plans.map(item => item.spec?.behaviour?.added), [['Search finds names.'], ['Search finds tags.']]);
});

test('unreviewed landings retain approved behaviour unless a later owner note may change it', async t => {
  const { store } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  for (const [index, approval, accept, keep] of [
    [0, '', '', true], [1, 'Approved as written.', 'Looks good.', true],
    [2, '', 'Only match aliases.', false], [3, 'Only match aliases.', '', false],
    [4, '', '', false], [5, '', '', false],
  ] as const) {
    const task = await store.createTask('trial', { title: 'Search', request: 'Search' });
    const owner_notes = 'The planner has already read this note.';
    const spec = await planSpec(store, { ...task, owner_notes }, answer(proposal(index === 4 ? [] : [`Search finds category ${index}.`])));
    await store.updateTask(task.id, current => ({ ...current, state: 'plan-ready', spec, owner_notes,
      landed_commit: commit, requirements: [{ text: 'Take screenshots.', note: 0 }] }));
    assert.ok((await store.transition(task.id, 'approve', approval)).ok);
    const checks = 'How to check it:\n1. Try search.\n\nBranch: `trial`';
    await store.updateTask(task.id, current => ({ ...current, result: 'Search is ready.\n\n' + checks,
      state: index === 5 ? 'landing' : 'ready', landing: index === 5 ? { checks_pending: false, resolved_files: ['search.ts'] } : undefined }));
    if (index === 5) assert.ok((await store.transition(task.id, 'ready')).ok);
    assert.ok((await store.transition(task.id, 'accept', accept)).ok);
    const landed = await store.transition(task.id, 'landed');
    assert.ok(landed.ok);
    const visible = landed.task.result.split('\nHow to check it:')[0];
    if (index === 2 || index === 3) assert.match(visible, /owner note after planning/);
    if (index === 5) assert.match(visible, /Files changed during landing/);
    assert.ok(landed.task.result.endsWith(checks));
    assert.equal(Boolean(landed.task.spec_landed?.added.length), keep);
  }
  await buildSpec(store, 'trial', async () => assert.fail('Do not classify new task requirements.'));
  const summary = await specSummary(store, 'trial', 'read');
  assert.deepEqual(summary.areas[0].requirements?.map((item: { text: string }) => item.text), ['Search finds category 0.', 'Search finds category 1.']);
});

test('a quick change saves only the behaviour confirmed by review', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.saveProject({ standing_spec: true }, 'trial');
  const task = await store.createTask('trial', { title: 'Search', request: 'Search' });
  task.worktree = repo;
  task.lane = 'fast';
  assert.equal(codeGates(project, task, []).some(gate => gate.key === 'review'), false);
  const coded = captureCodeSpec(task, proposal(['Search finds names.']));
  const gate = codeGates(project, coded, []).find(gate => gate.key === 'review')!;
  assert.ok(gate);
  assert.match(await promptFor(store, project, coded, 'review', '', [], undefined, 'fresh-session'), /1\. Added\. Search finds names\./);
  const spec_confirmation = confirmSpec(coded, { spec_confirmed: true, spec: proposal(['Search finds aliases.']) });
  const stamp = { commit, content_hash: 'content', context_hash: 'context' };
  await store.appendReview(task.id, { ...stamp, spec_confirmation, id: 'review', step: 'review', gate: 'review', round: 0,
    at: new Date().toISOString(), agent: 'codex', model: '', effort: '', result: 'passed', findings: [], notes: [] });
  await store.updateTask(task.id, current => ({ ...current, ...coded, state: 'landing', gates: [{ ...gate, ...stamp, status: 'passed' }] }));
  const landed = await store.transition(task.id, 'landed');
  assert.ok(landed.ok);
  assert.match(landed.task.result, /Review corrected the behaviour proposal/);
  const summary = await specSummary(store, 'trial', 'read');
  assert.deepEqual(summary.areas[0].requirements?.map((item: { text: string }) => item.text), ['Search finds aliases.']);
});

test('a reviewed quick feature story leaves the design open for approval', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.saveProject({ standing_spec: true }, 'trial');
  for (const [index, draft] of ['', 'Use a remote index.'].entries()) {
    const feature = 'feature/search-' + index;
    const quick = { ...await store.createTask('trial', { title: 'Quick search', request: 'Match aliases' }),
      feature, worktree: repo, lane: 'fast' as const };
    if (draft) await planSpec(store, quick, answer({ ...proposal(), design: draft }));
    const coded = captureCodeSpec(quick, proposal(['Search finds aliases.']));
    const gate = codeGates(project, coded, []).find(item => item.key === 'review')!;
    const stamp = { commit, content_hash: 'content', context_hash: 'context' };
    const spec_confirmation = confirmSpec(coded, { spec_confirmed: true });
    await store.appendReview(quick.id, { ...stamp, id: 'review', step: 'review', gate: 'review', round: 0, at: new Date().toISOString(),
      agent: 'codex', model: '', effort: '', result: 'passed', findings: [], notes: [], spec_confirmation });
    await store.updateTask(quick.id, task => ({ ...task, ...coded, state: 'landing', gates: [{ ...gate, ...stamp, status: 'passed' }] }));
    assert.ok((await store.transition(quick.id, 'landed')).ok);
    const design = await store.path('projects', 'trial', 'specs', 'features', encodeURIComponent(feature) + '.md');
    assert.match(await readFile(design, 'utf8'), /awaiting approval/);

    const next = { ...await store.createTask('trial', { title: 'Planned search', request: 'Approve search design' }), feature, worktree: repo };
    assert.equal((await stageSpecs(store, next)).get('search'), `- Search finds aliases. <!-- task: ${quick.id} -->\n`);
    const nextPlan = answer({ ...proposal(), design: 'Use a local index.' });
    const spec = await planSpec(store, next, nextPlan);
    assert.match(nextPlan.plan_markdown, /Feature design: Use a local index/);
    await store.updateTask(next.id, task => ({ ...task, feature, spec, state: 'landing' }));
    assert.ok((await store.transition(next.id, 'landed')).ok);
    assert.equal(await readFile(design, 'utf8'),
      `# ${feature}\n\nUse a local index.\n- ${quick.id}: Quick search\n- ${next.id}: Planned search\n`);
  }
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
