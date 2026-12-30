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
  const task = { id: 'web-1', project: 'site', state: 'ready', trying: {
    target: 'Browser', mode: 'fast', running: true, testCopy: true, reason: 'Starting the test copy',
  } };
  const render = () => tryHtml(task, { try: [{ name: 'Browser' }] }, { esc: String, webLinks, folderPath: String, pending: false });
  assert.match(render(), /Starting the test copy/);
  assert.doesNotMatch(render(), /Checking availability|Install and launch|Load this task|Confirm the app/);
  Object.assign(task.trying, { queued: true, reason: 'The Mac is busy (critical memory pressure)' });
  assert.match(render(), /role="status">The Mac is busy \(critical memory pressure\)/);
  Object.assign(task.trying, { queued: false, output: 'Backend URL: http://localhost:5000/api\n  Local:   http://localhost:4501/' });
  const row = render().split('<li data-key="target-Browser">')[1].split('</li>')[0];
  assert.match(row, />Running<\/span>/);
  assert.match(row, /Running at http:\/\/localhost:4501\//);
  assert.match(row, /<a href="http:\/\/localhost:4501\/" target="_blank" rel="noopener">Open<\/a><button[^>]*data-try-stop/);
  Object.assign(task.trying, { running: false, exit: 1, step: 'Failed: Missing build.',
    no_build: { message: 'Missing build.', command: 'npm run build && npx next start -p {port}' } });
  const failed = render().split('<li data-key="target-Browser">')[1].split('</li>')[0];
  assert.match(failed, /class="inline-error"[^>]*>Missing build\./);
  assert.match(failed, /<details class="adv"><summary>Suggested command<\/summary><code>npm run build && npx next start -p \{port\}<\/code>/);
  assert.match(failed, /href="\/p\/site\/settings\?section=release">Open Project settings to use this command/);
});

test('a queued Try it names the open run and its button stops that other task', async t => {
  const reason = 'Waiting for your open Try it of Develop on iPhone Duo. Stop it to start this one.';
  const trying = { running: true, queued: true, waiting_for: 'birds-0001', target: 'iPad', step: 'Waiting to start', reason };
  const task = { id: 'birds-0002', state: 'ready', trying };
  const project = { try: [{ name: 'iPad', full: 'build' }] };
  const html = tryHtml(task, project, helpers);
  assert.equal(html.split(reason).length, 2);
  assert.match(html, /data-try-stop="birds-0001"[^>]*>Stop it and start this one<\/button>/);

  const button = { dataset: { tryStop: trying.waiting_for }, hasAttribute: (attr: string) => attr === 'data-try-stop',
    closest: () => ({ dataset: { tryTask: task.id } }) };
  const refreshed = Promise.withResolvers<void>();
  const api = t.mock.fn(async (_path: string, _options: { body: unknown }) => ({ task: { trying: { running: false } } }));
  handleTryClick({ target: { closest: () => button } }, { current: { data: { task }, paint() {} }, api, refreshAll: refreshed.resolve } as never);
  await refreshed.promise;
  assert.equal(api.mock.calls.length, 1);
  assert.equal(api.mock.calls[0].arguments[0], '/api/tasks/birds-0001/try/stop');
  assert.deepEqual(api.mock.calls[0].arguments[1].body, { next: task.id });
  assert.equal(task.trying, trying);
});

test('a full simulator run shows Running and counts elapsed time from opening', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-23T23:00:12Z') });
  const opening = '2026-12-23T23:00:00.000Z';
  const task = { id: 'birds-1', state: 'ready', trying: {
    target: 'iPad', mode: 'full', running: true, step: 'Running', since: '2026-12-23T22:55:00.000Z', running_since: opening,
  } };
  const html = tryHtml(task, { try: [{ name: 'iPad' }] }, { esc: String, webLinks, folderPath: String, pending: false });
  const row = html.split('<li data-key="target-iPad">')[1].split('</li>')[0];
  assert.match(row, />Running<\/span>/);
  assert.ok(row.includes(`data-elapsed="${opening}">0:12</span> elapsed`));
  assert.doesNotMatch(row, /Building|5:12/);
});

test('simulator starts show progress until confirmation, then Stop and completed steps', () => {
  for (const mode of ['fast', 'full']) {
    const trying = { target: 'iPhone', mode, running: true, since: new Date().toISOString(),
      step: mode === 'fast' ? 'Starting the app' : 'Building' };
    const render = (run: object) => tryHtml({ id: 'birds-2', state: 'ready', trying: run },
      { try: [{ name: 'iPhone' }] }, { esc: String, webLinks, folderPath: String, pending: false });
    const starting = render(trying);
    assert.ok(starting.includes(trying.step));
    assert.match(starting, /data-elapsed/);
    if (mode === 'fast') assert.doesNotMatch(starting, /Building/);
    const ready = render({ ...trying, confirmed_at: trying.since, step: 'The app is open and ready to test' });
    assert.match(ready, /Confirmed[^]*The app is open and ready to test[^]*data-try-stop/);
    assert.doesNotMatch(ready, /data-elapsed|<strong>(Waiting|Running)\./);
    assert.ok(ready.includes(mode === 'fast' ? 'Build. <strong>Not needed.' : 'Build. <strong>Finished.'));
    assert.match(ready, /Install and launch. <strong>Launched/);
    assert.doesNotMatch(render({ ...trying, verification: 'failed', step: 'The app did not load' }), /data-elapsed/);
  }
});

test('a device run shows its step, elapsed time, device states and bounded live log', () => {
  const task = { id: 'devices-1', state: 'ready', trying: { running: true, step: 'Installing on Phone', commit: '123456789',
    since: new Date().toISOString(), devices: [{ name: 'Phone', status: 'installing' }, { name: 'Tablet', status: 'waiting' }],
    issues: { warnings: 3, errors: 1 },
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
  assert.match(html, /<p class="hint">3 warnings, 1 error<\/p>[\s\S]*<pre class="log"/);
  assert.doesNotMatch(html, /output line 0\./);
  assert.match(html, /Showing the last 120 lines/);
  assert.match(html, /output line 1\.[\s\S]*output line 120\./);
  task.trying.output = task.trying.log = '';
  assert.match(render(), /Watch the build[\s\S]*Waiting for output/);
});

test('a running device install disables the install actions and names the devices in a muted note', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'active-devices', state: 'ready', trying: { running: true, since: new Date().toISOString(),
    devices: [{ id: 'phone', name: 'Phone', status: 'waiting' }, { id: 'tablet', name: 'Tablet', status: 'waiting' }] } };
  const project = { try: [{ full: '{device}', clean_flag: '--clean' }] };
  const paint = Promise.withResolvers<void>();
  const api = t.mock.fn(async () => ({ targets: [{ device: true, id: 'phone', name: 'Phone', pickable: true }] }));
  loadTryTargets(task, project, { api, paint: paint.resolve });
  await paint.promise;
  const button = { hasAttribute: (name: string) => name === 'data-try-install', dataset: { tryOne: 'phone' },
    closest: () => ({ dataset: { tryTask: task.id } }) };
  handleTryClick({ target: { closest: () => button } }, { api, current: { data: { task }, paint: () => {} } } as never);
  const render = () => tryHtml(task, project, { esc: String, webLinks, folderPath: String, pending: false });
  const html = render();
  assert.equal(api.mock.callCount(), 1);
  assert.equal(html.match(/data-try-install[^>]*\bdisabled\b/g)?.length, 3);
  assert.match(html, /<p class="hint" role="status">Building for Phone and Tablet\. You can install when it finishes\.<\/p>/);
  assert.doesNotMatch(html, /inline-error/);
  task.trying.devices[0].status = 'installed';
  assert.match(render(), /You can install again when it finishes\./);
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
  const api = async (path: string, options?: { method?: string; body?: unknown }) => {
    paths.push(path);
    if (options?.method === 'POST') {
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

const helpers = { esc: String, webLinks, folderPath: String, pending: false };

test('Try develop shows Open and Stop from the task try status', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'trial-0112', state: 'ready', feature_work: { action: 'try', branch: 'develop' } };
  const project = { try: [{ name: 'Browser' }] };
  const run = { target: 'Browser', running: true, testCopy: true, output: 'http://localhost:4501/' };
  const painted = Promise.withResolvers<void>();
  loadTryTargets(task, project, { api: async () => ({ targets: [], run }), paint: painted.resolve });
  await painted.promise;
  const html = tryHtml(task, project, helpers);
  assert.match(html, /href="http:\/\/localhost:4501\/"[^>]*>Open<\/a><button[^>]*data-try-stop/);
});

test('one target has one row and shared check instructions preserve the original ticks', async () => {
  const lead = 'On your screen: On a test copy (Try it): ';
  const task = { id: 'single-row', state: 'ready', check_steps: [lead + 'open it.', lead + 'read it.'] };
  const project = { try: [{ name: 'start' }], build_speed: { last: { ms: 120000 } } };
  const painted = Promise.withResolvers<void>();
  loadTryTargets(task, project, { api: async () => ({ targets: [{ name: 'start', status: 'build', testCopy: true }] }), paint: painted.resolve });
  await painted.promise;
  const render = () => tryHtml(task, project, helpers);
  const html = render();
  assert.match(html, /<div class="card">\s*<ul class="rows flat cols"><li data-key="target-start">[^]*?tone-quiet">Needs a full build[^]*?Last full build took 2 min[^]*?Build and try/);
  assert.equal(html.match(/>start</g)?.length, 1);
  assert.doesNotMatch(html, /data-try-select|Connected devices|On your screen|On a test copy \(Try it\)/);
  assert.equal(html.match(/On a test copy:/g)?.length, 1);
  assert.match(html, />Open it\.<\/span>/);
  const button = { dataset: { tryCheck: '0' }, checked: true, hasAttribute: (attr: string) => attr === 'data-try-check',
    closest: () => ({ dataset: { tryTask: task.id } }) };
  handleTryClick({ target: { closest: () => button } }, { current: { data: { task } } } as never);
  task.check_steps.reverse();
  task.check_steps[0] = 'On your screen: read it.';
  assert.match(render(), /data-try-check="1"[^>]+checked> <span>On your screen: On a test copy \(Try it\): open it\./);
});

test('building and failed targets keep progress and recovery beside the target', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const project = { try: [{ name: 'A' }, { name: 'B' }, { name: 'Phone', full: '{device}' }] };
  const task = { id: 'build-rows', state: 'ready' };
  const painted = Promise.withResolvers<void>();
  loadTryTargets(task, project, { api: async () => ({ targets: [{ name: 'A', status: 'ready' }, { name: 'B', status: 'build' }] }), paint: painted.resolve });
  await painted.promise;
  const running = { target: 'A', mode: 'full', running: true, since: new Date().toISOString() };
  const render = (trying: object) => tryHtml({ ...task, trying }, project, helpers);
  const primaryLabels = (html: string) => Array.from(html.matchAll(/<button class="primary"[^>]*>([^<]*)/g), match => match[1]);
  assert.deepEqual(primaryLabels(render({})), ['Try it now']);
  const deviceFirst = tryHtml({ ...task, launch_check: { target: 'Phone' } }, project, helpers);
  assert.deepEqual(primaryLabels(deviceFirst), ['Install on selected devices']);
  const html = render(running);
  const [a, b] = html.split('<li data-key="target-').slice(1);
  assert.match(a, /Building…[^]*?role="status"[^]*?data-elapsed[^]*?data-try-stop/);
  assert.match(b, /data-try-start="B"[^>]*disabled/);
  assert.ok(a.includes("<summary>Steps</summary>"));
  assert.ok(!b.includes("<summary>Steps</summary>"));
  const stopped = render({ ...running, running: false, exit: 1, step: 'Stopped trying this task.' }).split('<li data-key="target-B">')[0];
  assert.match(stopped, /tone-good">Ready[^]*?Try it now[^]*?Full build/);
  assert.doesNotMatch(stopped, /tone-bad/);
  const failed = render({ ...running, running: false, exit: 1, step: 'Failed: build error' }).split('<li data-key="target-B">')[0];
  assert.match(failed, /tone-bad">Failed[^]*?Build and try/);
  const missed = render({ ...running, running: false, verification: 'failed' }).split('<li data-key="target-B">')[0];
  assert.match(missed, /tone-bad">Did not load[^]*?Build and try[^]*?role="alert">The app did not load/);
});

test('a device install hides the base commit and shows the actual build and latest output', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'device-progress', state: 'ready', base: 'c29aab1e' };
  const project = { try: [{ full: '{device}' }] };
  const button = { dataset: { tryOne: 'phone' }, hasAttribute: (attr: string) => attr === 'data-try-install',
    closest: () => ({ dataset: { tryTask: task.id } }) };
  const trying = { running: true, step: 'Building', commit: 'c294cb48', output: 'Starting\nCompiling React-Core\n',
    devices: [{ id: 'phone', name: 'Phone', status: 'waiting' }] };
  const refreshed = Promise.withResolvers<void>();
  handleTryClick({ target: { closest: () => button } }, { current: { data: { task }, paint() {} },
    api: async () => ({ task: { trying } }), refreshAll: refreshed.resolve } as never);
  const devices = () => tryHtml(task, project, helpers).split('id="try-devices"')[1].split('</section>')[0];
  assert.doesNotMatch(devices(), /Building commit|c29aab1e/);
  await refreshed.promise;
  assert.match(devices(), />building<[^]*Building commit <code>c294cb48<[^]*>Compiling React-Core</);
});

test('the locked device row can install just that device and displays its progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { id: 'device-row', state: 'ready' };
  const project = { try: [{ full: '{device}' }] };
  const device = { id: 'phone', name: 'Phone', status: 'locked', device: true, pickable: true };
  const painted = Promise.withResolvers<void>();
  const untrusted = { ...device, id: 'tablet', status: 'not trusted', pickable: false };
  loadTryTargets(task, project, { api: async () => ({ targets: [device, untrusted] }), paint: painted.resolve });
  await painted.promise;
  const render = () => tryHtml(task, project, helpers);
  assert.match(render(), /tone-wait">not trusted/);
  assert.match(render(), /tone-quiet">locked[^]*?data-try-one="phone" aria-label="Install on Phone"\s*>Install/);
  const button = { dataset: { tryOne: 'phone' }, hasAttribute: (attr: string) => attr === 'data-try-install',
    closest: () => ({ dataset: { tryTask: task.id } }) };
  const trying = { running: true, step: 'Installing on Phone', devices: [{ ...device, status: 'installing', message: 'Copying app' }] };
  const api = t.mock.fn(async () => ({ task: { trying } }));
  const refreshed = Promise.withResolvers<void>();
  handleTryClick({ target: { closest: () => button } }, { current: { data: { task }, paint() {} }, api, refreshAll: refreshed.resolve } as never);
  assert.deepEqual(api.mock.calls[0].arguments, ['/api/tasks/device-row/try', { method: 'POST', body: { devices: ['phone'] }, action: { control: button, busy: 'Installing…', managed: true } }]);
  await refreshed.promise;
  assert.match(render(), /data-key="device-phone"[^]*?>installing<[^]*?Copying app[^]*?data-try-one="phone"[^>]*disabled>Install[^]*?<\/ul>\s*<p class="hint" role="status"><strong>Installing on Phone/);
});

test('a device launch check puts the install controls ahead of the simulator rows', () => {
  const project = { try: [{ name: 'Simulator', full: 'just sim' }, { name: 'Phones', full: 'just device {device}' }] };
  const task = { id: 'device-launch', state: 'ready', launch_check: { target: 'Phones' } };
  const html = tryHtml(task, project, helpers);
  assert.match(html, /id="try-devices"[^]*?Simulator builds here do not install the release build on your phone[^]*?data-key="target-Simulator"/);
  assert.match(tryHtml({ ...task, launch_check: undefined }, project, helpers), /data-key="target-Simulator"[^]*?id="try-devices"/);
});

test('Try it shows Android only when offered and gives a picker, a disabled reason or Stop', async () => {
  const context = { esc: String, webLinks, folderPath: String, pending: false };
  const project = { try: [] };
  const task = { id: 'android-picker', state: 'ready', worktree: '/copy', trying: undefined };
  const render = () => tryHtml(task, project, context);
  assert.doesNotMatch(render(), /Android emulator/);
  const status = { android: true, phones: [{ serial: 'usb1', name: 'Pixel 8', connection: 'USB', state: 'unauthorized' }], emulators: [{ name: 'Pixel_9_Pro', running: true }, { name: 'Tablet', running: false }], reason: '' };
  const load = async () => {
    const paint = Promise.withResolvers<void>();
    loadTryTargets(task, project, { api: async () => ({ targets: [structuredClone(status)] }), paint: paint.resolve }, false);
    await paint.promise;
  };
  await load();
  assert.match(render(), /<label[^>]+><strong>Android emulator/);
  assert.match(render(), /data-try-phone="usb1"[^>]*disabled[\s\S]*accept the USB debugging prompt/);
  assert.match(render(), /Pixel_9_Pro \(open\)[\s\S]*Tablet/);
  assert.match(render(), /class="primary" data-try-android\s*>Build and try/);
  task.worktree = '/updated-copy';
  status.emulators = [];
  status.reason = 'Install Android SDK Platform-Tools in Android Studio to add adb.';
  await load();
  assert.match(render(), /data-try-android disabled/);
  assert.match(render(), /Install Android SDK Platform-Tools/);
  Object.assign(task, { trying: { android: { name: 'Pixel_9_Pro' }, running: true, step: 'Waiting for Android to boot', issues: { warnings: 2, errors: 0 } } });
  assert.match(render(), /Waiting for Android to boot[\s\S]*data-try-stop/);
  assert.match(render(), /2 warnings, 0 errors/);
  assert.equal(render().match(/data-try-stop/g)?.length, 1);
});
