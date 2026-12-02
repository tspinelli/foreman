import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTryTargets, sendBackNote, tryHtml } from '../src/ui/page-try.js';
import { webLinks } from '../src/ui/view-helpers.js';

test('Try it shows the full-build fallback when a fast launch has no confirmation', () => {
  const task = { id: 'birds-1', state: 'ready', check_steps: ['Open a bird', 'Read its name'],
    trying: { target: 'iPad', mode: 'fast', running: true, verification: 'failed' } };
  const html = tryHtml(task, { try: [{ name: 'iPad' }] }, { esc: String, webLinks: String, folderPath: String, pending: false });
  assert.match(html, /The app did not load this task’s code/);
  assert.match(html, /data-mode="full"[^>]*>Build and try/);
  assert.match(html, /data-try-stop/);
  assert.doesNotMatch(html, /The app loaded this task’s code/);
  assert.equal(sendBackNote('Please fix this', task.check_steps, new Set(['Open a bird'])), 'Please fix this\n\nChecks still to do\n- Read its name');
});

test('the web Try it card shows startup, the wait reason and the test copy link', () => {
  const task = { id: 'web-1', state: 'ready', trying: {
    target: 'Browser', mode: 'fast', running: true, testCopy: true, reason: 'Starting the test copy',
  } };
  const render = () => tryHtml(task, { try: [{ name: 'Browser' }] }, { esc: String, webLinks, folderPath: String, pending: false });
  assert.match(render(), /Starting the test copy/);
  assert.doesNotMatch(render(), /Checking availability|Install and launch|Load this task|Confirm the app/);
  Object.assign(task.trying, { queued: true, reason: 'The Mac is busy (critical memory pressure)' });
  assert.match(render(), /role="status">The Mac is busy \(critical memory pressure\)/);
  Object.assign(task.trying, { queued: false, output: 'Local: http://localhost:4501/' });
  assert.match(render(), /Open the test copy at <a href="http:\/\/localhost:4501\/"/);
});

test('a device run shows its step, elapsed time, device states and bounded live log', () => {
  const task = { id: 'devices-1', state: 'ready', trying: { running: true, step: 'Installing on Phone', commit: '123456789',
    since: new Date().toISOString(), devices: [{ name: 'Phone', status: 'installing' }, { name: 'Tablet', status: 'waiting' }],
    output: Array.from({ length: 121 }, (_, i) => `output line ${i}.`).join('\n'), log: '/copy/try.log' } };
  const render = () => tryHtml(task, { try: [{ name: 'Phone', full: '{device}' }], build_speed: { last: { ms: 120000 } } },
    { esc: String, webLinks, folderPath: String, pending: false });
  const html = render();
  assert.match(html, /role="status"[\s\S]*Installing on Phone/);
  assert.match(html, /<span aria-live="off" data-elapsed="[^"]+">0:\d\d<\/span> elapsed/);
  assert.match(html, /A full build usually takes about 2 min/);
  assert.match(html, /Building commit <code>12345678/);
  assert.match(html, /Phone<\/strong>[^\n]*>installing</);
  assert.match(html, /Tablet<\/strong>[^\n]*>waiting</);
  assert.match(html, /data-live><summary>Watch the build/);
  assert.doesNotMatch(html, /output line 0\./);
  assert.match(html, /Showing the last 120 lines/);
  assert.match(html, /output line 1\.[\s\S]*output line 120\./);
  task.trying.output = task.trying.log = '';
  assert.match(render(), /Watch the build[\s\S]*Waiting for output/);
});

test('a stale Try it copy names both commits and offers to refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'copy-1', state: 'ready', base: '123456789', feature_work: { action: 'try' } };
  const project = { try: [{ name: 'Browser' }] };
  const copy = { branch: 'feature/birds', commit: task.base, latest: 'abcdef012', behind: true };
  const painted = Promise.withResolvers<void>();
  loadTryTargets(task, project, { api: async () => ({ targets: [], copy }), paint: painted.resolve });
  await painted.promise;
  const html = tryHtml(task, project, { esc: String, webLinks, folderPath: String, pending: false });
  assert.match(html, /feature\/birds has newer commits \(abcdef01\) than this Try it copy \(12345678\)/);
  assert.match(html, /data-try-refresh[^>]*>Refresh the copy/);
});
