import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fixture } from './context-fixture.ts';
import { specCleaner } from '../src/core/spec-clean.ts';
import { buildSpec, recordSpec, renderRow, specSummary, undoSpec } from '../src/core/standing-spec.ts';
import { esc } from '../src/ui/view-helpers.js';

const source = await readFile(new URL('../src/ui/page-context.js', import.meta.url), 'utf8');
const specRows = runInNewContext(source.slice(source.indexOf('function specRows'), source.indexOf('export const context')) + 'specRows', { esc });

test('opening a Spec area reveals escaped requirements and the source task title without the file comment', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Save <choices>', request: 'Remember settings' });
  await mkdir(await store.path('projects', 'trial', 'specs'), { recursive: true });
  await writeFile(await store.path('projects', 'trial', 'specs', 'app-settings.md'), `- Remember <theme> <!-- task: ${task.id} -->\n`);
  const html = specRows((await specSummary(store, 'trial', 'read')).areas, '');
  assert.match(html, /<details class="adv"[^>]*><summary>App settings .*1 requirement<\/span><\/summary>/);
  assert.ok(html.includes(`Remember &lt;theme&gt; <a href="/t/${task.id}">Save &lt;choices&gt;</a>`));
  assert.doesNotMatch(html, /task:|<!--/);
});

test('the Spec filter matches words in requirement text and hides unrelated rows', () => {
  const html = specRows([
    { name: 'app-settings', requirements: [{ text: 'Remember the theme' }, { text: 'Restore sound' }] },
    { name: 'search', requirements: [{ text: 'Find names' }] },
  ], 'THEME remember');
  assert.match(html, /App settings.*1 requirement[\s\S]*Remember the theme/);
  assert.doesNotMatch(html, /Restore sound|Search|Find names/);
});

function contextPage(api: Function) {
  const paints: string[] = [];
  const body = { querySelectorAll: () => [] };
  const empty = () => '';
  const page = runInNewContext(source.slice(source.indexOf('const tabs')).replace('export const context', 'const context') + '\ncurrent = context; context;', {
    esc, api, clearTimeout, contextNotes: empty,
    document: { getElementById: (id: string) => id === 'context-body' ? body : null },
    patch: (_: unknown, html: string) => paints.push(html),
  });
  Object.assign(page, { p: 'trial', data: {}, status: {}, proposals: [], specFilter: '',
    waitingPanel: empty, skillsPanel: empty, rulesPanel: empty, reviewCard: empty });
  return { page, paints };
}

test('Context shows Spec beside the other tabs only for enabled projects and keeps the card inside its panel', async () => {
  const { page, paints } = contextPage(async () => ({ areas: [] }));
  await page.selectTab('waiting');
  assert.doesNotMatch(paints.at(-1)!, /context-(tab|panel)-spec|Standing spec/);
  page.data.standing_spec = {};
  await page.selectTab('skills');
  assert.deepEqual([...paints.at(-1)!.matchAll(/data-context-tab="(\w+)"/g)].map(m => m[1]), ['waiting', 'rules', 'notes', 'skills', 'spec']);
  assert.doesNotMatch(paints.at(-1)!, /Standing spec/);
  await page.selectTab('spec');
  assert.match(paints.at(-1)!, /id="context-panel-spec"[^>]*tabindex="0"><p[^>]*>[^<]*<\/p><section class="card">.*Standing spec/);
});

test('Repeating Rebuild after every line is dropped keeps the spec empty and Undo available until a task changes it', async t => {
  const { store } = await fixture(t);
  await store.saveProject({ standing_spec: true }, 'trial');
  const text = 'Search matches aliases.';
  const behaviour = { area: 'search', added: [text], changed: [], removed: [] };
  const source = await store.createTask('trial', { title: 'Search aliases', request: text });
  await store.updateTask(source.id, task => ({ ...task, state: 'done', landed_commit: 'a'.repeat(40), spec_landed: behaviour }));
  const clean = specCleaner(async (_, run) => run(async () => [{ id: 1, action: 'drop', reason: 'Superseded.' }]));
  const build = () => buildSpec(store, 'trial', async () => assert.fail('Saved behaviour needs no classification.'), { clean });
  const summary = () => specSummary(store, 'trial', 'read');
  const { page } = contextPage(summary);
  page.data.standing_spec = {};
  await page.selectTab('spec');
  assert.match(page.specCard(), />Build the first spec<\/button>/);
  await build();
  assert.equal((await summary()).areas[0].requirements[0].text, text);
  await build();
  assert.deepEqual((await summary()).areas, []);
  await build();
  await page.loadSpec();
  assert.deepEqual(page.spec.areas, []);
  assert.equal(page.spec.failed, undefined);
  const card = page.specCard();
  assert.match(card, /Dropped lines \(1\)/);
  assert.match(card, /Superseded\./);
  assert.match(card, />Rebuild<\/button>/);
  assert.match(card, /data-context-action="undo-spec"/);
  assert.doesNotMatch(card, /Build the first spec/);
  await undoSpec(store, 'trial');
  assert.equal(await readFile(await store.path('projects', 'trial', 'specs', 'search.md'), 'utf8'), renderRow(source.id, text) + '\n');

  await build();
  assert.equal((await summary()).undo, true);
  const later = await store.createTask('trial', { title: 'Restore aliases', request: text });
  await recordSpec(store, { ...later, spec: { area: 'search', behaviour } });
  await page.loadSpec();
  assert.equal(page.spec.areas[0].requirements[0].text, text);
  assert.doesNotMatch(page.specCard(), /data-context-action="undo-spec"/);
  const removal = await store.createTask('trial', { title: 'Remove aliases', request: 'Remove aliases.' });
  await recordSpec(store, { ...removal, spec: { area: 'search', behaviour: { ...behaviour, added: [],
    removed: [{ line: 1, before: renderRow(later.id, text) }] } } });
  await build();
  await page.loadSpec();
  assert.equal(page.spec.areas[0].lines, 0);
  assert.doesNotMatch(page.specCard(), /data-context-action="undo-spec"/);
  await assert.rejects(undoSpec(store, 'trial'), /Undo is no longer available/);
});

test('Spec loads only on selection and keeps the same card through loading, error and retry', async () => {
  const calls: string[] = [];
  const { page, paints } = contextPage(async (path: string) => {
    calls.push(path);
    if (calls.length === 1) throw new Error('Offline');
    return { areas: [
      { name: 'first', requirements: [{ text: 'Other' }] },
      { name: 'theme', requirements: [{ text: 'Use <dark>' }] },
    ] };
  });
  page.data.standing_spec = {};
  for (const tab of ['waiting', 'rules', 'notes', 'skills']) await page.selectTab(tab);
  assert.equal(calls.length, 0);
  await page.selectTab('spec');
  assert.match(paints.at(-2)!, /<section class="card"><p[^>]*>Loading requirements/);
  assert.match(paints.at(-1)!, /<section class="card"><p[^>]*>Couldn’t load requirements/);
  await page.selectTab('spec');
  assert.deepEqual(calls, ['/api/projects/trial/context/spec', '/api/projects/trial/context/spec']);
  assert.match(paints.at(-1)!, /<section class="card">[\s\S]*Use &lt;dark&gt;/);
  for (const filter of ['', 'dark']) {
    assert.match(specRows(page.spec.areas, filter), /<li id="spec-row-theme"><details class="adv" id="spec-area-theme">/);
  }
});
