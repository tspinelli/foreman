import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mountDiff } from '../src/ui/diff.js';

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
