import assert from 'node:assert/strict';
import test from 'node:test';
import { handleTryClick, loadTryTargets, sendBackNote, tryHtml } from '../src/ui/page-try.js';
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
  assert.match(html, /This usually takes about 2 min/);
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
  const api = t.mock.fn(async () => ({ targets: [], copy }));
  loadTryTargets(task, project, { api, paint: painted.resolve });
  await painted.promise;
  const html = tryHtml(task, project, { esc: String, webLinks, folderPath: String, pending: false });
  assert.match(html, /feature\/birds has newer commits \(abcdef01\) than this Try it copy \(12345678\)/);
  assert.match(html, /data-try-refresh[^>]*>Refresh the copy/);
  const section = { dataset: { tryTask: task.id }, querySelector: () => null };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => section } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  t.mock.timers.tick(15000);
  assert.equal(api.mock.callCount(), 2, 'feature Try it polling continues without device markup');
});

test('locked devices stay pickable, recheck faster on screen and explain install refusals', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'locked-phone', state: 'ready' };
  const project = { try: [{ full: '{device}' }] };
  let top = 10;
  const section = { dataset: { tryTask: task.id }, querySelector: () => ({
    getBoundingClientRect: () => ({ top, bottom: top + 100 }),
  }) };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { getElementById: () => section } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerHeight: 900 } });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const paths: string[] = [];
  let status = 'locked';
  const deviceList = (status: string) => ({ targets: [{ device: true, id: 'phone', name: 'Phone', status, pickable: true }] });
  const poll = Promise.withResolvers<ReturnType<typeof deviceList>>();
  const recheck = Promise.withResolvers<ReturnType<typeof deviceList>>();
  let overlap = false;
  const api = async (path: string, options?: { body: unknown }) => {
    paths.push(path);
    if (options) {
      assert.deepEqual(options.body, { devices: ['phone'] });
      throw new Error('Reconnect Phone and try again.');
    }
    if (overlap) return path.endsWith('?recheck=1') ? recheck.promise : poll.promise;
    return deviceList(status);
  };
  const paint = t.mock.fn();
  const current = { data: { task }, project, paint };
  const click = (attribute: string, dataset = {}) => {
    const button = { hasAttribute: (name: string) => name === attribute, checked: true, dataset, closest: () => section };
    handleTryClick({ target: { closest: () => button } }, { api, current, refreshAll: () => {} } as never);
  };
  const render = () => tryHtml(task, project, { esc: String, webLinks: String, folderPath: String, pending: false });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  loadTryTargets(task, project, { api, paint });
  await settle();
  assert.match(render(), /data-try-device="phone"\s*> Phone/);
  t.mock.timers.tick(4999);
  assert.equal(paths.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(paths.length, 2);
  assert.equal(paint.mock.callCount(), 1, 'an unchanged device list does not repaint');

  top = 1000;
  t.mock.timers.tick(5000);
  assert.equal(paths.length, 2, 'offscreen polling does not fetch');
  top = 10;
  click('data-try-device', { tryDevice: 'phone' });
  assert.match(render(), /data-try-install>Install on 1 device/);
  click('data-try-install');
  await settle();
  assert.match(render(), /data-try-install>Install on 1 device<\/button>\s*<\/div>\s*<p class="hint">To offer a clean build,[^\n]*<\/p>\s*<p class="inline-error" role="alert">Reconnect Phone and try again/);

  overlap = true;
  t.mock.timers.tick(5000);
  assert.match(paths.at(-1)!, /\/try$/);
  const paintsBeforeRecheck = paint.mock.callCount();
  click('data-try-recheck');
  assert.match(paths.at(-1)!, /\/try\?recheck=1$/);
  assert.match(render(), /data-try-recheck disabled[^\n]*Checking…/);
  assert.equal(paint.mock.callCount(), paintsBeforeRecheck + 1, 'the manual recheck shows the busy state immediately');
  poll.resolve(deviceList('ready'));
  await settle();
  assert.match(render(), /data-try-recheck disabled[^\n]*Checking…/);
  assert.match(render(), />locked<\/span>/, 'the superseded poll does not update the device status');

  const paintsWhileChecking = paint.mock.callCount();
  recheck.resolve(deviceList('locked'));
  await settle();
  assert.match(render(), /data-try-recheck>Check again/);
  assert.doesNotMatch(render(), /Checking…/);
  assert.equal(paint.mock.callCount(), paintsWhileChecking + 1, 'an unchanged manual recheck clears the busy state on screen');

  overlap = false;
  status = 'ready';
  click('data-try-recheck');
  assert.match(paths.at(-1)!, /\/try\?recheck=1$/);
  await settle();
  t.mock.timers.tick(14999);
  assert.equal(paths.length, 6);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(paths.length, 7);
});
