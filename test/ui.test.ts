import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('live refresh leaves selected output in place and local addresses are clickable', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const selected = {};
  let restored: unknown[] = [];
  const selection = { isCollapsed: false, anchorNode: selected, anchorOffset: 0, focusNode: selected, focusOffset: 4, setBaseAndExtent: (...args: unknown[]) => { restored = args; } };
  const log = { dataset: { log: 'try-task' }, contains: (node: unknown) => node === selected, scrollTop: 10, clientHeight: 20, scrollHeight: 30 };
  let visibleLog = log;
  const replacement = { ...log, scrollHeight: 60, replaceWith: (old: typeof log) => { visibleLog = old; } };
  const patch = runInNewContext(source.slice(source.indexOf('function patch('), source.indexOf('\n// ---------- actions')) + '\npatch', {
    window: { getSelection: () => selection },
    document: { activeElement: null, getElementById: () => null },
  });
  let html = 'Open http://127.0.0.1:3000';
  const el = {
    get innerHTML() { return html; },
    set innerHTML(value) { html = value; visibleLog = replacement; },
    contains: (node: unknown) => node === selected,
    querySelectorAll: (selector: string) => selector === 'pre[data-log]' ? [visibleLog] : [],
  };
  patch(el, 'Updated output');
  assert.equal(el.innerHTML, 'Updated output', 'surrounding controls still refresh');
  assert.equal(visibleLog, log, 'the selected log keeps its original nodes');
  assert.deepEqual(restored, [selected, 0, selected, 4]);
  assert.equal(log.scrollTop, 10, 'selection does not force the log to scroll');
  selection.isCollapsed = true;
  patch(el, 'Updated output');
  assert.equal(visibleLog, replacement, 'fresh output appears once selection is cleared');
  const webLinks = runInNewContext(source.slice(source.indexOf('function webLinks('), source.indexOf('\n// Minimal, safe markdown')) + '\nwebLinks');
  assert.equal(webLinks('Open http://127.0.0.1:3000'), 'Open <a href="http://127.0.0.1:3000" target="_blank" rel="noopener">http://127.0.0.1:3000</a>');
});

test('the UI sends the selected artifact in a DELETE request body', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  let request: RequestInit | undefined;
  const api = runInNewContext(source.slice(source.indexOf('async function api('), source.indexOf('\nconst sameDay')) + '\napi', {
    fetch: async (_path: string, init: RequestInit) => {
      request = init;
      return { ok: true, json: async () => ({}) };
    },
  });
  await api('/api/projects/trial/release/storage/file', { method: 'DELETE', body: { file: '/temp/app.zip' } });
  assert.equal(request?.method, 'DELETE');
  assert.equal(request?.body, '{"file":"/temp/app.zip"}');
});
