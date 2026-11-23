import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mountDiff } from '../src/ui/diff.js';
import { parseConflicts, mapResults, conflictSentence, resultOrigins } from '../src/ui/conflicts.js';

test('conflict snapshots support both marker styles and leave incomplete blocks in context', () => {
  const text = ['before', '<<<<<<< HEAD', 'task', '||||||| base', 'old', '=======', 'main', '>>>>>>> incoming',
    'between', '<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> incoming', '<<<<<<< unfinished', 'after'].join('\r\n');
  assert.deepEqual(parseConflicts(text), [
    { stable: ['before'] }, { conflict: { ours: ['task'], base: ['old'], theirs: ['main'] } },
    { stable: ['between'] }, { conflict: { ours: ['a'], base: null, theirs: ['b'] } },
    { stable: ['<<<<<<< unfinished', 'after'] },
  ]);
});

test('conflict results use ordered stable anchors and share a range when the boundary is unclear', () => {
  const block = '<<<<<<< HEAD\ntask\n=======\nmain\n>>>>>>> incoming';
  const source = ['old preface', 'start', block, 'anchor', block, block, '}', block, 'end'].join('\n');
  const proposed = ['new preface', 'start', 'first', 'anchor', 'second', '}', 'third', '}', 'fourth', 'end'];
  const { cards, outside } = mapResults(parseConflicts(source), proposed.join('\n'));
  assert.deepEqual(cards.map(c => [c.start, c.end, c.sure, c.count, c.result]), [
    [2, 3, true, 1, ['first']], [4, 9, false, 3, ['second', '}', 'third', '}', 'fourth']],
  ]);
  assert.equal(outside, ['old preface', ...proposed.slice(1), ''].join('\n'));
});

test('conflict sentences describe the kept occurrences and call out text found only in the base', () => {
  const card = { base: ['original:existing'], ours: ['waive block_only existing'], theirs: ['existing ask warning auto'],
    result: ['waive block_only existing ask warning auto'], sure: true };
  assert.equal(conflictSentence(card), 'Kept both: the task added waive and block_only; main added ask, warning, and auto.');
  const multiline = { base: ['A'], ours: ['A', 'B'], theirs: ['A', 'C'], result: ['A', 'B', 'C'], sure: true };
  assert.equal(conflictSentence(multiline), 'Kept both: the task added B; main added C.');
  assert.equal(resultOrigins(multiline).result.some(t => t.origin === 'new'), false);
  assert.equal(conflictSentence({ ...multiline, base: null, theirs: ['A'], result: multiline.ours }),
    'Rewrote this part; compare the versions below.');
  assert.equal(conflictSentence({ ...card, result: card.ours }), "Kept this task's version; main's change (ask, warning, and auto) was left out.");
  const edited = { ...card, result: ['waive waive ask original'] };
  const { result } = resultOrigins(edited);
  assert.deepEqual(result.filter(t => t.text.trim()).map(t => t.origin), ['task', 'new', 'main', 'new']);
  assert.match(conflictSentence(edited), /wrote new text that is in neither version: waive and original\./);
  assert.equal(conflictSentence({ ...card, sure: false }), 'Rewrote this part; compare the versions below.');
});

function browser(t: TestContext) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
  for (const [key, value] of Object.entries({ localStorage: storage, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }) })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return storage;
}

function viewer(before: string, after: string) {
  const listeners = new Map();
  const host = {
    innerHTML: '',
    contains: () => true,
    querySelector: () => null,
    addEventListener: (name, fn) => listeners.set(name, fn),
  };
  mountDiff(host, { before, after, name: 'Rules' });
  return { host, split: () => listeners.get('click')({ target: { closest: () => ({ dataset: { view: 'split' } }) } }) };
}

test('supplied text shows the same additions and removals in both layouts', t => {
  browser(t);
  const { host, split } = viewer('a\nb\nc', 'a\nB\nc\nd');
  const counts = /class="p">\+2<\/b> <b class="m">−1</;
  assert.match(host.innerHTML, /table class="unified wrap"/);
  assert.match(host.innerHTML, counts);
  split();
  assert.match(host.innerHTML, /table class="split wrap"/);
  assert.match(host.innerHTML, /class="code d">b<\/td>.*class="code a">B<\/td>/);
  assert.match(host.innerHTML, counts);
  assert.doesNotMatch(host.innerHTML, /data-comment|data-since/);
});

test('viewers share the saved layout and work when storage is unavailable', t => {
  const storage = browser(t);
  viewer('old', 'new').split();
  assert.match(viewer('', 'another change').host.innerHTML, /table class="split wrap"/);
  storage.getItem = storage.setItem = () => { throw new Error('Storage unavailable'); };
  const { host, split } = viewer('old', '');
  assert.match(host.innerHTML, /table class="unified wrap"/);
  split();
  assert.match(host.innerHTML, /table class="split wrap"/);
});
