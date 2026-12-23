import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { atomicWrite } from '../src/core/files.ts';
import { specCleaner } from '../src/core/spec-clean.ts';
import { buildSpec, checkSpec, recordSpec, renderRow, specSummary, undoSpec } from '../src/core/standing-spec.ts';
import { recordProviderProbe } from '../src/worker/providers.ts';
import { EventParser } from '../src/worker/runner.ts';
import { specAgentCleaner } from '../src/worker/spec-seed.ts';

const project = 'trial';
const noSeed = async () => assert.fail('An existing spec needs cleanup, not a replay of landed tasks.');

async function setup(t: Parameters<typeof fixture>[0]) {
  const { store } = await fixture(t);
  await store.saveProject({ standing_spec: true }, project);
  const path = await store.path('projects', project, 'specs', 'search.md');
  const task = (title: string) => store.createTask(project, { title, request: title });
  const put = (content: string) => atomicWrite(path, content);
  const read = () => readFile(path, 'utf8');
  const summary = () => specSummary(store, project, 'read');
  const rebuild = (start: Parameters<typeof specCleaner>[0], background = false) =>
    buildSpec(store, project, noSeed, { clean: specCleaner(start), background });
  return { store, task, put, read, summary, rebuild };
}

test('Rebuild drops a test-only line and reports its reason and source', async t => {
  const { store, task, put, summary, rebuild } = await setup(t);
  const { id } = await task('Add search');
  await put(renderRow(id, 'Run the search tests.') + '\n');
  await rebuild(async (_, run) => run(async () => [{ id: 1, action: 'drop', reason: 'This line asks for a test.' }]));
  const result = await summary();
  assert.deepEqual(result.areas, []);
  assert.deepEqual(result.rebuild, { kept: 0, rewritten: 0, merged: 0, dropped: 1,
    drops: [{ area: 'search', text: 'Run the search tests.', sources: [id], reason: 'This line asks for a test.',
      tasks: [{ task: id, title: 'Add search' }] }] });

  await t.test('Rebuild resumes read-only batches, restores context on fallback and records incremental usage', async () => {
    await store.saveProject({ model_rules: { plan: { agent: 'codex', model: '' } } }, project);
    const settings = { ...await store.readSettings(), ceilings: { codex: null } };
    await store.writeSettings(settings);
    for (const agent of ['codex', 'claude'] as const)
      await recordProviderProbe(store, settings, agent, { installed: true, signed_in: true });
    const feature = await task('Open feature story');
    const story = await task('Finished feature story');
    const direct = await task('Later direct landing');
    const finish = await task('Finish the feature');
    const effective = { area: 'search', added: ['Search displays aliases.'], changed: [], removed: [] };
    const date = (day: number) => `2025-01-0${day}T12:00:00.000Z`;
    for (const [index, entry] of [id, feature.id, story.id, direct.id, finish.id].entries()) {
      await store.updateTask(entry, current => ({ ...current, state: 'done', landed_commit: 'a'.repeat(40),
        feature: entry === feature.id ? 'feature/open' : entry === story.id ? 'feature/finished' : undefined,
        ...(entry === finish.id && { feature_work: { action: 'finish' as const, branch: 'feature/finished' },
          spec_finished: { [story.id]: effective } }),
      }));
      await store.appendEvent(entry, { t: date(index + 1), type: 'landed', text: 'Landed', data: { to: 'done' } });
    }
    await store.updateTask(id, current => ({ ...current, title: 'Edited older source' }));
    const lines = ['Run the search tests.', ...Array.from({ length: 600 }, (_, n) => `Search shows result ${n}.`)];
    await put(lines.map(text => renderRow(id, text)).join('\n') + '\n');
    const totals = [
      { input: 100, cached: 30, output: 10 }, { input: 170, cached: 90, output: 16 },
      { input: 60, cached: 10, output: 5 }, { input: 80, cached: 25, output: 8 },
    ];
    let turn = 0;
    const clean = specAgentCleaner(async options => {
      const batch = turn++;
      assert.equal(options.agent, 'codex');
      assert.equal(options.readonly, true);
      assert.equal(options.research, true);
      assert.equal(options.web, false);
      assert.equal(options.codexResumable, true);
      assert.equal(options.sessionId, [undefined, 'original', 'original', 'fresh'][batch]);
      assert.match(options.historyPrompt!, /Clean this project's standing spec[\s\S]*decisions.jsonl[\s\S]*published_at/);
      if (!batch) assert.equal(options.prompt, options.historyPrompt);
      else assert.match(options.prompt, /^Read the current batch/);
      const jsonLines = async (name: string) => (await readFile(join(options.cwd, name), 'utf8')).trim().split('\n').filter(Boolean)
        .map(line => JSON.parse(line));
      if (batch === 2) assert.equal((await jsonLines('decisions.jsonl')).length, 400);
      if (!batch) {
        const evidence = await jsonLines('tasks.jsonl');
        const byId = new Map(evidence.map(entry => [entry.id, entry]));
        assert.deepEqual(evidence.filter(entry => entry.published_at).map(entry => entry.id), [id, direct.id, story.id, finish.id]);
        assert.equal(byId.get(id).published_at, date(1));
        assert.equal(byId.get(feature.id).scope, 'feature');
        assert.equal(byId.get(feature.id).published_at, undefined);
        assert.equal(byId.get(story.id).published_by, finish.id);
        assert.equal(byId.get(story.id).published_at, date(5));
        assert.deepEqual(byId.get(story.id).behaviour, effective);
      }
      const entries = await jsonLines('batch.jsonl');
      assert.equal(entries.length, batch === 3 ? 1 : 200);
      const parser = new EventParser('codex');
      // The third invocation models the runner falling back to a new thread.
      parser.sessionId = batch < 2 ? 'original' : 'fresh';
      parser.tokens = totals[batch];
      parser.final = JSON.stringify(entries.map(({ id }) => id === 1
        ? { id, action: 'drop', reason: 'This line asks for a test.' } : { id, action: 'keep' }));
      return { parser, exit: 0 };
    });
    await buildSpec(store, project, noSeed, { clean });
    assert.equal(turn, 4);
    assert.equal((await summary()).rebuild.kept, 600);
    const usage = (await store.readUsage({ project })).filter(entry => entry.task === 'spec:' + project);
    assert.deepEqual(usage.map(entry => [entry.session_id, entry.tokens]), [
      ['original', totals[0]], ['original', { input: 70, cached: 60, output: 6 }],
      ['fresh', totals[2]], ['fresh', { input: 20, cached: 15, output: 3 }],
    ]);
  });
});

test('Rebuild merges duplicate lines with both sources', async t => {
  const { task, put, read, summary, rebuild } = await setup(t);
  const first = await task('Find birds');
  const second = await task('Find more birds');
  await put(renderRow(first.id, 'Search finds bird names.') + '\n' + renderRow(second.id, 'Search finds names of birds.') + '\n');
  await rebuild(async (_, run) => run(async (ids, _, faults) => {
    if (!faults) return [{ id: 1, action: 'keep' }, { id: 2, action: 'rewrite', text: 'Search  finds bird names!' }];
    assert.deepEqual(ids, [2]);
    assert.match(faults.get(2) ?? '', /already appears on line 1/);
    return [{ id: 2, action: 'merge', into: 1 }];
  }));
  assert.equal(await read(), renderRow(first.id + ', ' + second.id, 'Search finds bird names.') + '\n');
  const result = await summary();
  assert.equal(result.rebuild.kept, 1);
  assert.equal(result.rebuild.merged, 1);
  assert.deepEqual(result.areas[0].requirements[0].sources, [
    { task: first.id, title: first.title }, { task: second.id, title: second.title },
  ]);
});

test('Rebuild corrects an invalid rewrite once and saves a line that passes the rules', async t => {
  const { task, put, read, rebuild, summary } = await setup(t);
  const { id } = await task('Add filter');
  const valid = 'Search filters results by region.';
  const original = renderRow(id, 'Update filters for regions.') + '\n';
  await put(original);
  await rebuild(async (_, run) => run(async () => []));
  assert.equal(await read(), original);
  assert.equal((await summary()).failed, true);
  assert.equal((await summary()).undo, false);
  let batches = 0;
  await rebuild(async (_, run) => run(async (ids, _, faults) => {
    assert.deepEqual(ids, [1]);
    if (++batches === 1) return [{ id: 1, action: 'rewrite', text: 'Add region filters in search.ts.' }];
    assert.match(faults?.get(1) ?? '', /file names/);
    return [{ id: 1, action: 'rewrite', text: valid }];
  }));
  assert.equal(batches, 2);
  assert.deepEqual(checkSpec({ area: 'search', added: [valid], changed: [], removed: [] }).notes, []);
  assert.equal(await read(), renderRow(id, valid) + '\n');
  assert.equal((await summary()).failed, undefined);
});

test('Undo restores the files including concurrent landings and stays unavailable after a later spec change', async t => {
  const { store, task, put, read, summary, rebuild } = await setup(t);
  const source = await task('Add search');
  const old = 'Search finds names.';
  const next = 'Search matches names.';
  await put(renderRow(source.id, old) + '\n');
  const land = async (add: string, before?: string) => {
    const entry = await task(add);
    await recordSpec(store, { ...entry, spec: { area: 'search', behaviour: { area: 'search',
      added: before ? [] : [add], removed: [], changed: before ? [{ line: 1, before, text: add }] : [] } } });
    return entry.id;
  };
  const rewrite = async () => [{ id: 1, action: 'rewrite', text: next }, { id: 2, action: 'keep' }];
  let late = '';
  await rebuild(async (_, run) => {
    assert.equal((await summary()).running, true);
    await rebuild(async () => assert.fail('A second rebuild must not start.'));
    late = await land('Search sorts results.');
    return run(async () => [{ id: 1, action: 'rewrite', text: next }]);
  });
  const extra = renderRow(late, 'Search sorts results.') + '\n';
  assert.equal(await read(), renderRow(source.id, next) + '\n' + extra);
  assert.equal((await summary()).undo, true);
  await rebuild(async (_, run) => run(async ids => ids.map(id => ({ id, action: 'keep' }))));
  await undoSpec(store, project);
  assert.equal(await read(), renderRow(source.id, old) + '\n' + extra);
  assert.equal((await summary()).undo, false);

  await rebuild(async (_, run) => run(rewrite));
  const later = await land('Search matches nicknames.', renderRow(source.id, next));
  await land(next, renderRow(later, 'Search matches nicknames.'));
  assert.equal((await summary()).areas[0].requirements[0].text, next);
  assert.equal((await summary()).undo, false);
  await assert.rejects(undoSpec(store, project), /Undo is no longer available/);
});

test('Rebuild preserves lines cited in unfinished approved plans including a landed feature story', async t => {
  const { store, task, put, read, summary, rebuild } = await setup(t);
  const { id } = await task('Add search');
  const rows = [renderRow(id, 'Update search options.'), `- Search keeps  its filters. <!-- task: ${id} -->`,
    renderRow(id, 'Search finds names.'), renderRow(id, 'Search sorts names.')];
  await put(rows.join('\n') + '\n');
  const cites = (index: number) => ({ area: 'search', added: [], changed: [], removed: [{ line: index + 1, before: rows[index] }] });
  const pending = await task('Change search options');
  await store.updateTask(pending.id, task => ({ ...task, state: 'queued', spec: { area: 'search', behaviour: cites(0) } }));
  const quick = await task('Quick removal of filters');
  await store.updateTask(quick.id, task => ({ ...task, state: 'done', feature: 'feature/search',
    landed_commit: 'a'.repeat(40), spec_landed: cites(1) }));
  const corrected = await task('Review moves the citation');
  await store.updateTask(corrected.id, task => ({ ...task, state: 'done', feature: 'feature/search',
    landed_commit: 'a'.repeat(40), spec: { area: 'search', behaviour: cites(3) }, spec_landed: cites(2) }));
  const late = await task('Approve a change after Rebuild starts');
  await rebuild(async (lines, run) => {
    assert.deepEqual(lines.map(line => line.fixed), [true, true, true, false]);
    return run(async ids => {
      assert.deepEqual(ids, [4]);
      await store.updateTask(late.id, task => ({ ...task, state: 'queued', spec: { area: 'search', behaviour: cites(3) } }));
      return [{ id: 4, action: 'rewrite', text: 'Search orders names.' }];
    });
  });
  assert.equal(await read(), rows.join('\n') + '\n');
  assert.equal((await summary()).rebuild.kept, 4);
  assert.equal((await summary()).undo, false);
});
