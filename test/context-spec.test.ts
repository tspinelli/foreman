import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fixture } from './context-fixture.ts';
import { specSummary } from '../src/core/standing-spec.ts';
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
    esc, api, contextNotes: empty,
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
