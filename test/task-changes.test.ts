import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mountDiff } from '../src/ui/diff.js';
import { changeActionsBelowDiff, mountSinceAccepted, sinceAcceptedCard } from '../src/ui/page-task-changes.js';

const patch = [
  'diff --git a/photo.js b/photo.js',
  '@@ -1,6 +1,6 @@',
  ' first line',
  ' unchanged one',
  ' unchanged two',
  ' unchanged three',
  ' unchanged four',
  '-old label',
  '+new label',
  'diff --git a/photo.test.js b/photo.test.js',
  '@@ -0,0 +1 @@',
  '+new assertion',
].join('\n');

function viewer(t: TestContext, report?: object, api?: () => Promise<never>) {
  for (const [key, value] of Object.entries({ scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: true }) })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  type Click = (event: { target: { closest: () => { dataset: Record<string, string> } } }) => void;
  let click: Click;
  const host = {
    innerHTML: '',
    contains: () => true,
    querySelector: () => null,
    addEventListener(name: string, handler: Click) { if (name === 'click') click = handler; },
  };
  mountDiff(host, { taskChanges: true, patch: api ? undefined : patch, api, report });
  return { host, choose: (dataset: Record<string, string>) => click({ target: { closest: () => ({ dataset }) } }) };
}

test('Changes shows the summary, file reasons and the selected diff in each view', t => {
  const { host, choose } = viewer(t, {
    plain_words: 'Photo labels now include the angle. The bird name is still read first.',
    file_reasons: [{ file: 'photo.js', reason: 'Read the angle aloud.' }],
    tests_added: 1, outside_request: '',
  });
  assert.match(host.innerHTML, /In plain words[\s\S]*Photo labels now include the angle/);
  assert.match(host.innerHTML, /2 files, 2 lines added, 1 removed\. 1 test added\./);
  assert.match(host.innerHTML, /Nothing outside the request/);
  assert.match(host.innerHTML, /Read the angle aloud/);
  assert.match(host.innerHTML, /aria-pressed="true">Only what changed/);
  assert.match(host.innerHTML, /class="sign">-<\/td><td class="code"><del>old label<\/del>/);
  assert.doesNotMatch(host.innerHTML, /first line|new assertion/);

  choose({ view: 'whole' });
  assert.match(host.innerHTML, /aria-pressed="true">Whole file/);
  assert.match(host.innerHTML, /first line/);
  assert.doesNotMatch(host.innerHTML, /Show \d+ unchanged lines/);

  choose({ view: 'split' });
  assert.match(host.innerHTML, /aria-pressed="true">Side by side/);
  assert.match(host.innerHTML, /class="code d"><span class="sign">-<\/span> <del>old label<\/del>.*class="code a"><span class="sign">\+<\/span> new label/);

  choose({ selectFile: '1' });
  assert.match(host.innerHTML, /data-select-file="1" aria-pressed="true"/);
  assert.match(host.innerHTML, /new assertion/);
  assert.doesNotMatch(host.innerHTML, /old label/);
});

test('Changes opens older task diffs with just filenames and counts in the file list', t => {
  const { host } = viewer(t);
  assert.match(host.innerHTML, /no saved plain-words summary/);
  assert.match(host.innerHTML, /<code>photo\.js<\/code><span class="dv-stat">\+1 −1<\/span>\s*<\/button>/);
  assert.match(host.innerHTML, /<del>old label<\/del>/);
});

test('Changes keeps the saved summary visible while loading and after a diff error', async t => {
  const { host } = viewer(t, {
    plain_words: 'Photo labels now include the angle.',
    tests_added: 1, outside_request: '',
  }, async () => { throw new Error('Could not read the diff.'); });

  assert.match(host.innerHTML, /Photo labels now include the angle/);
  assert.match(host.innerHTML, /role="status">Loading the changed files and line counts/);
  await Promise.resolve();
  assert.match(host.innerHTML, /In plain words[\s\S]*Photo labels now include the angle[\s\S]*1 test added/);
  assert.match(host.innerHTML, /role="alert">Could not read the diff\. Reload the task to try again/);
  assert.doesNotMatch(host.innerHTML, /0 files|0 lines added/);
});

test('Changes keeps stuck and decision actions in the stage rail', () => {
  assert.equal(changeActionsBelowDiff('changes', { state: 'ready' }), true);
  assert.equal(changeActionsBelowDiff('changes', { state: 'stuck' }), false);
  assert.equal(changeActionsBelowDiff('changes', { state: 'decision' }), false);
  assert.equal(changeActionsBelowDiff('overview', { state: 'ready' }), false);
});

test('A finished task shows the saved documentation comparison when opened', () => {
  const resolved = { before: '# Usage\nTask instructions\n', after: '# Usage\nTask instructions\nMain instructions\n' };
  const comparison = [{ file: 'README.md', removed: [], added: [], resolved }];
  const task = { state: 'done', landing: { docs_resolved: ['README.md'] }, since_accepted: comparison };
  const html = sinceAcceptedCard(task, String);
  assert.match(html, /id="since-accepted"><summary>How the documentation conflict was resolved/);
  assert.match(html, /data-since-diff="0"/);
  assert.equal(sinceAcceptedCard({ ...task, since_accepted: undefined }, String), '');
  assert.equal(sinceAcceptedCard({ ...task, landing: undefined }, String), '');

  const panel = { open: true, ontoggle() {} };
  const slot = { parentElement: panel, dataset: { sinceDiff: '0' }, hasAttribute: () => false, setAttribute() {} };
  const card = { open: false, querySelectorAll: () => [slot], ontoggle() {} };
  const mounted: object[] = [];
  mountSinceAccepted({ querySelector: () => card }, task, (host: object, diff: object) => mounted.push({ host, diff }));
  assert.deepEqual(mounted, []);
  card.open = true;
  card.ontoggle();
  assert.deepEqual(mounted, [{ host: slot, diff: { name: 'README.md', ...resolved } }]);
});
