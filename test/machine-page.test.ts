import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { canRestart, capture, detectIncidents, machineIncidentMonitor, stopHelper, watchRegistrations } from '../src/worker/machine-incidents.ts';
import { Alerts } from '../src/server/alerts.ts';
import { foldMachineReadings } from '../src/worker/machine-readings.ts';
import { historySummary } from '../src/server/machine-page.ts';
import { bindChart, chart, machine, renderMachine } from '../src/ui/page-machine.js';
import { recordLearnedRule, runAloneRule } from '../src/worker/learned-rules.ts';
import { fixture } from './server-fixture.ts';

const minute = 60_000;
const bootAge = 11 * 24 * 60 * minute;
const quickLook = { pid: 123, parent: 1, uid: 501, start: 0, cpu: 0, bytes: 0, name: 'QuickLookUIService',
  executable: '/System/Library/Frameworks/QuickLookUI.framework/Versions/A/XPCServices/QuickLookUIService.xpc/Contents/MacOS/QuickLookUIService' };
const fsevents = { ...quickLook, name: 'fseventsd', uid: 0,
  executable: '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd' };

function sampleFor(minutes: number, row: typeof quickLook, threads: number, age = bootAge) {
  let result = detectIncidents(new Map(), [], new Map(), 0, age, 501);
  for (let i = 0; i <= minutes; i++) {
    result = detectIncidents(result.next, [row], new Map([[row.pid, threads]]), i * minute, age + i * minute, 501);
  }
  return result.incidents;
}

test('Machine identifies the runnable-thread leader only during high load with measured low CPU', () => {
  // The former load-based hint has been replaced by the sustained-thread card.
  assert.equal(sampleFor(9, quickLook, 511).length, 0);
  assert.deepEqual(sampleFor(10, quickLook, 511)[0].reasons, ['threads']);
  const html = renderMachine({ now: 0, reading: undefined, history: { points: [], waiting: [], changes: [] }, incidents: [{
    name: quickLook.name, description: 'Shows file previews', cpu: 0, bytes: 0,
    uptimeMs: bootAge, reasons: ['threads'], threads: 511, details: undefined, restart: { pid: quickLook.pid, start: quickLook.start },
  }] });
  const cards = html.match(/<section class="card stack machine-incident">[\s\S]*?<\/section>/g);
  assert.ok(cards, 'Machine should show a sustained-thread incident card');
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.match(card, /<h2>QuickLookUIService<\/h2>/);
  assert.match(card, /Shows file previews\. It has held 511 threads for at least 10 minutes\./);
  assert.match(card, /data-helper-pid="123" data-helper-start="0">Restart<\/button>/);
  assert.doesNotMatch(html, /has the most runnable threads/);
  assert.equal(sampleFor(10, quickLook, 299).length, 0);
  assert.equal(sampleFor(10, { ...quickLook, uid: 502 }, 511).length, 0);
});

test('Machine reports sustained Apple helper CPU or growing memory after startup', () => {
  assert.equal(sampleFor(50, { ...fsevents, cpu: 100 }, 0).length, 0);
  assert.deepEqual(sampleFor(60, { ...fsevents, cpu: 100 }, 0)[0].reasons, ['cpu']);
  const unversioned = fsevents.executable.replaceAll('/Versions/A', '');
  assert.deepEqual(sampleFor(60, { ...fsevents, executable: unversioned, cpu: 100 }, 0)[0].reasons, ['cpu']);
  assert.equal(sampleFor(60, { ...fsevents, uid: 501, cpu: 100 }, 0).length, 0);
  for (const name of ['cfprefsd', 'distnoted', 'notifyd']) {
    const helper = { ...quickLook, name, executable: `/usr/sbin/${name}`, cpu: 100 };
    assert.deepEqual(sampleFor(60, helper, 0)[0].reasons, ['cpu']);
  }
  assert.equal(sampleFor(60, { ...quickLook, name: 'notifyd', executable: '/usr/sbin/other/notifyd', cpu: 100 }, 0).length, 0);
  assert.equal(sampleFor(60, { ...fsevents, cpu: 100 }, 0, 0).length, 0);
  assert.equal(sampleFor(60, { ...fsevents, bytes: 1.2e9 }, 0).length, 0);
  let result = detectIncidents(new Map(), [], new Map(), 0, bootAge, 501);
  for (let i = 0; i <= 60; i++) {
    result = detectIncidents(result.next, [{ ...fsevents, bytes: 1.2e9 + i * 1e6 }], new Map(), i * minute, bootAge, 501);
  }
  assert.deepEqual(result.incidents[0].reasons, ['memory']);
  result = detectIncidents(new Map(), [], new Map(), 0, bootAge, 501);
  for (let i = 0; i <= 60; i++) {
    result = detectIncidents(result.next, [{ ...fsevents, bytes: i === 0 ? 1.2e9 : 1.3e9 }], new Map(), i * minute, bootAge, 501);
  }
  assert.equal(result.incidents.length, 0);
  assert.equal(sampleFor(60, { ...fsevents, name: 'WindowServer', cpu: 100 }, 0).length, 0);
});

test('Machine withholds Restart for other programs and refuses a reused PID', async () => {
  const other = { ...quickLook, name: 'Other', executable: '/Applications/Other' };
  assert.equal(canRestart(other, 501), false);
  const html = renderMachine({ now: 0, reading: undefined, history: { points: [], waiting: [], changes: [] }, incidents: [{
    name: other.name, cpu: 0, bytes: 0, uptimeMs: bootAge, reasons: ['threads'], threads: 511,
    description: undefined, restart: undefined, details: undefined,
  }] });
  assert.match(html, /Try quitting and reopening this program/);
  assert.doesNotMatch(html, /data-helper-pid/);
  const expected = { ...quickLook, uid: process.getuid!() };
  const signals: string[] = [];
  await assert.rejects(stopHelper(expected, async () => ({ ...other, uid: expected.uid }), (_, signal) => {
    signals.push(String(signal));
    return true;
  }), /helper has changed or stopped/);
  assert.equal(signals.length, 0);
  const waits: number[] = [];
  const signal: typeof process.kill = (_, value) => { signals.push(String(value)); return true; };
  const wait = async (ms?: number) => { waits.push(ms ?? 0); };
  const result = await stopHelper(expected, async () => expected, signal, wait);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(waits, [5000, 250]);
  assert.equal(result.stopped, false);
  signals.length = 0;
  let reads = 0;
  const newer = { ...expected, start: expected.start + 1000 };
  assert.equal((await stopHelper(expected, async () => reads++ === 0 ? expected : newer, signal, wait)).stopped, true);
  assert.deepEqual(signals, ['SIGTERM']);
});

function incidentHarness(initial: typeof quickLook) {
  let at = 0;
  let row = initial;
  let psFails = false;
  let threads: number | undefined = 511;
  let samples = 0, restarts = 0, captures = 0;
  const monitor = machineIncidentMonitor({} as Parameters<typeof machineIncidentMonitor>[0], {
    now: () => at, uptime: () => bootAge / 1000, owner: 501,
    machineProcesses: async () => {
      if (psFails) throw new Error('ps unavailable');
      return { rows: [row], cpuTop: undefined, memoryTop: undefined, services: [] };
    },
    threadCounts: async () => {
      samples++;
      if (threads === undefined) throw new Error('top unavailable');
      return new Map([[row.pid, threads]]);
    },
    stopHelper: async () => { restarts++; return { stopped: false, message: 'Still listed.' }; },
    capture: async (_, incident, rows) => {
      captures++;
      incident.details = { cpu: incident.process.cpu, bytes: incident.process.bytes, uptimeMs: bootAge,
        watches: watchRegistrations('fsevent_add_client: pid 123 /private/example', rows) };
    },
  });
  return { monitor, samples: () => samples, restarts: () => restarts, captures: () => captures,
    async read(minuteNumber: number, count: number | null = 511, fail = false, process = initial) {
      at = minuteNumber * minute;
      threads = count ?? undefined;
      psFails = fail;
      row = process;
      await monitor.sample();
    },
    async warm(minutes: number) {
      for (let i = 0; i <= minutes; i++) await this.read(i);
    },
  };
}

test('Machine samples thread counts no more than once a minute and never restarts automatically', async () => {
  const h = incidentHarness(quickLook);
  await h.warm(10);
  await h.read(10);
  await h.read(10.5);
  assert.equal(h.samples(), 11);
  assert.deepEqual(h.monitor.view()[0].restart, { pid: 123, start: 0 });
  assert.equal(h.restarts(), 0);
  await assert.rejects(h.monitor.restart({ pid: 123, start: 0 }), /Confirm Restart/);
  await assert.rejects(h.monitor.restart({ pid: 123, start: 1, confirmed: true }), /changed or stopped/);
  assert.equal(h.restarts(), 0);
  const restart = h.monitor.restart({ pid: 123, start: 0, confirmed: true });
  await assert.rejects(h.monitor.restart({ pid: 123, start: 0, confirmed: true }), { status: 409, message: /already in progress/ });
  assert.equal((await restart).message, 'Still listed.');
  assert.equal(h.restarts(), 1);
  assert.equal(h.monitor.view().length, 1);
});

test('Machine clears a thread card on recovery and keeps it through unavailable readings', async () => {
  const h = incidentHarness(quickLook);
  await h.warm(10);
  await h.read(11, 511, true);
  assert.equal(h.monitor.view().length, 1);
  await h.read(12, 511);
  await h.read(13, null);
  await h.read(14, null);
  assert.equal(h.monitor.view()[0].threads, 511);
  await h.read(15, 299);
  assert.deepEqual(h.monitor.view(), []);
  assert.equal(h.restarts(), 0);
  assert.equal(h.captures(), 0);
});

test('Machine captures system file-watch details once and shows Mac restart advice only for the system helper', async () => {
  const h = incidentHarness({ ...fsevents, cpu: 100, bytes: 1.2e9 });
  await h.warm(60);
  const first = h.monitor.view()[0];
  assert.equal(first.systemFileWatcher, true);
  assert.equal(first.restart, undefined);
  assert.deepEqual(first.details?.watches, [['fseventsd', 1]]);
  assert.equal(h.captures(), 1);
  await h.read(61, 511, true);
  await h.read(62);
  assert.equal(h.captures(), 1);
  assert.deepEqual(h.monitor.view()[0].details, first.details);
  const render = (incidents: ReturnType<typeof h.monitor.view>) => renderMachine({
    now: 0, reading: undefined, history: { points: [], waiting: [], changes: [] }, incidents,
  });
  const html = render(h.monitor.view());
  assert.match(html, /File changes may be noticed late and tests may fail at random\. Restart the Mac/);
  assert.match(html, /<summary>Details<\/summary>[\s\S]*fseventsd \(1\)/);
  assert.doesNotMatch(html, /data-helper-pid|private\/example/);
  const impostor = incidentHarness({ ...fsevents, uid: 501, executable: '/Applications/fseventsd', cpu: 100 });
  await impostor.warm(10);
  assert.equal(impostor.captures(), 0);
  assert.equal(impostor.monitor.view()[0].systemFileWatcher, undefined);
  assert.match(render(impostor.monitor.view()), /Try quitting and reopening this program/);
  assert.doesNotMatch(render(impostor.monitor.view()), /Restart the Mac|data-helper-pid/);
});

test('Machine saves the first fseventsd reading and recent file-watch counts once per incident', async t => {
  const { store } = await fixture(t, undefined, { inMemory: true, sample: false });
  const runLog = t.mock.fn(async (_file: string, _args: string[], _options: { timeout: number }) => ({
    stdout: [
      'fsevent_add_client: pid 456 /private/first',
      'fsevent_add_client: pid=456 /private/second',
      'fsevent_add_client: pid:789 /private/third',
      'fsevent_add_client: pid 999 /private/fourth',
      'fsevent_remove_client: pid 789 /private/third',
    ].join('\n'),
  }));
  let at = bootAge;
  let row = { ...fsevents, start: bootAge - 60 * minute, cpu: 100, bytes: 1.2e9 };
  let saved: Promise<void> | undefined;
  const monitor = machineIncidentMonitor(store, {
    now: () => at, uptime: () => at / 1000, owner: 501,
    threadCounts: async () => new Map(),
    machineProcesses: async () => ({
      rows: [row, { ...quickLook, pid: 456, name: 'Editor', executable: '/Applications/Editor' },
        { ...quickLook, pid: 789, name: 'Finder', executable: '/System/Library/CoreServices/Finder' }],
      cpuTop: undefined, memoryTop: undefined, services: [],
    }),
    capture: (store, incident, rows, at) => { saved = capture(store, incident, rows, at, runLog); return saved; },
  });
  for (; at < bootAge + 60 * minute; at += minute) await monitor.sample();
  assert.deepEqual(monitor.view(), []);
  assert.equal(runLog.mock.callCount(), 0);

  await monitor.sample();
  assert.ok(saved, 'The first fseventsd card should trigger a snapshot');
  await saved;
  assert.equal(runLog.mock.callCount(), 1);
  const [file, args, options] = runLog.mock.calls[0].arguments;
  assert.equal(file, '/usr/bin/log');
  assert.deepEqual(args, ['show', '--last', '5m', '--style', 'compact', '--info', '--predicate',
    'process == "fseventsd" AND eventMessage CONTAINS "fsevent_add_client"']);
  assert.equal(options.timeout, 5000);

  const recordedAt = at;
  const details = { cpu: 100, bytes: 1.2e9, uptimeMs: 120 * minute,
    watches: [['Editor', 2], ['Finder', 1], ['Unknown program', 1]] };
  at += minute;
  row = { ...row, cpu: 95, bytes: 1.3e9 };
  await monitor.sample();
  assert.equal(runLog.mock.callCount(), 1);
  assert.deepEqual(monitor.view()[0].details, details);
  assert.deepEqual(JSON.parse(await readFile(await store.path('fseventsd-incident.json'), 'utf8')), { at: recordedAt, ...details });
});

test('Machine cache-size warning displays measured MB and KB', async () => {
  const { cacheSizeWarningValue } = await import('../src/server/cache-health.ts');
  const usage = { jobs: 0, server: 0, other: 0, total: 0 };
  const reading = { at: 0, logicalCores: 1, totalMemoryBytes: 1024 ** 3, cores: usage, memory: usage,
    ownerActive: true, allowed: { cores: 1, memoryBytes: 1024 ** 3 } };
  for (const [bytes, expected] of [[46500000, '46.5 MB'], [46500, '46.5 KB']] as const) {
    const value = cacheSizeWarningValue(bytes);
    assert.equal(value, expected);
    const html = renderMachine({ now: 0, reading, history: { points: [], waiting: [], changes: [] },
      alerts: [{ id: 'cache-size', title: 'Cache size', measure: 'Limit 25 GB', value }] });
    assert.ok(html.includes(`Limit 25 GB. ${expected}`));
  }
});

test('Machine renders a plain runnable-thread hint', () => {
  const html = renderMachine({
    now: 0, cpu_percent: 80.7, load_one: 22.4, incidents: [{ name: 'node', reasons: ['threads'], threads: 305, uptimeMs: 2 * 60 * minute,
      description: undefined, cpu: 0, bytes: 0, details: undefined, restart: undefined }],
    reading: { at: 0, logicalCores: 10, totalMemoryBytes: 32e9,
      cores: { jobs: 0.1, server: 1, other: 7.8, total: 8.9 },
      memory: { jobs: 0, server: 0.1e9, other: 30e9, total: 30.1e9 },
      ownerActive: true, allowed: { cores: 0.2, memoryBytes: 9.6e9 } },
    history: { points: [], waiting: [], changes: [] },
  });
  const nowPanel = html.split('<h2>Now ')[1].split('</section>')[0];
  assert.ok(nowPanel.includes('CPU in use over the last minute: 80.7%. One-minute load average: 22.4.'));
  assert.match(html, /<section class="card stack machine-incident"><h2>node<\/h2>[\s\S]*305 threads[\s\S]*Try quitting and reopening this program/);
  assert.doesNotMatch(nowPanel, /305 threads/);
});

test('Machine replays the phone screenshot while minute CPU is still measuring', () => {
  // page-machine-390-dark-after.png shows load 19.1 with no minute CPU reading yet.
  const html = renderMachine({
    now: 0, load_one: 19.1,
    reading: { at: 0, logicalCores: 10, totalMemoryBytes: 32e9,
      cores: { jobs: 0, server: 1.5, other: 6.3, total: 7.9 },
      memory: { jobs: 0, server: 0.1e9, other: 27.4e9, total: 27.5e9 },
      ownerActive: false, allowed: { cores: 1.1, memoryBytes: 19.9e9 } },
    history: { points: [], waiting: [], changes: [] },
  });
  const nowPanel = html.split('<h2>Now ')[1].split('</section>')[0];
  assert.match(nowPanel, /CPU in use over the last minute: Measuring\. One-minute load average: 19\.1\./);
  assert.doesNotMatch(nowPanel, /runnable threads/);
});

test('Machine renders Mac readings, jobs and history', () => {
  const now = Date.UTC(2026, 10, 27, 12);
  const usage = { jobs: 2, server: 0.2, other: 1, total: 3.2 };
  const job = { id: 'job', task: 'guide-0001', kind: 'code', project: 'guide', at: now - 90000, cores: 2, bytes: 1024 ** 3 };
  const point = { at: now - 30000, elapsed: 30000, waits: [0,0,0,0,0,30000], used: 2, allowed: 5, server: 0.2, idle: false };
  const html = renderMachine({
    now, task_titles: { 'guide-0001': 'First task', 'guide-0002': 'Next task' },
    reading_error: 'Foreman could not measure the Mac. Process list timed out.', cpu_percent: 10, load_one: 60,
    incidents: [{ name: 'QuickLookUIService', reasons: ['threads'], threads: 511, uptimeMs: bootAge,
      description: undefined, cpu: 0, bytes: 0, details: undefined, restart: undefined }],
    reading: { at: now, logicalCores: 10, totalMemoryBytes: 8 * 1024 ** 3, cores: usage, memory: usage, ownerActive: true, allowed: { cores: 5, memoryBytes: 4 * 1024 ** 3 } },
    alerts: [{ id: "machine-reading", title: "Machine readings unavailable", value: "No reading yet", firing: true }],
    cache: { bytes: 46500000, files: 600000, processes: [{ name: 'fseventsd', cpu: 95, bytes: 3 * 1024 ** 3 }], warning: 'The cache needs attention.' },
    prepared_pruning: [{ project: 'Field Guide', before: 4 * 1024 ** 3, after: 1024 ** 3, at: now }],
    running: [{ ...job, cores: 1 }], waiting: [{ ...job, label: 'First job', waiting: true, front: true, reason: 'Waiting for resources.' },
      { ...job, id: 'next', task: 'guide-0002', label: 'Next job', waiting: true, reason: 'Waiting for another job.' }],
    history: { from: now - 86400000, now, utilization: 0.4, waiting: [['Task slots are full.', 30000]],
      points: [point, { ...point, at: now, used: 0, idle: true }], changes: [{ at: now, limit: 'test_files_at_once', before: 2, after: 3 }] },
    costs: [{ project: 'guide', kind: 'code', samples: 5, usualSeconds: 120, measured: { cores: 2, memory: 1 } }],
    projects: [{ id: 'guide', name: 'Field Guide' }],
    file_sizes: [{ file: 'src/ui/styles.css', size: 92558, growth: 5000, suggest: true, can_tidy: true, findings: ["Line 10: 8 duplicate lines with src/ui/other.js at line 2."] }],
  });

  assert.match(html, /Latest reading just now/);
  assert.doesNotMatch(html, /Machine readings unavailable/);
  assert.match(html, /Cache size is 46\.5 MB/);
  assert.match(html, /1 core, 1 GB/);
  assert.match(html, /input in the last five minutes/);
  assert.equal((html.match(/<line x1=/g) || []).length, 2);
  assert.ok(html.indexOf('<h2>Running') < html.indexOf('<h2>Waiting'));
  assert.match(html, /Largest source files[\s\S]*14 days[\s\S]*src\/ui\/styles\.css[\s\S]*\+5\D?000 bytes\.[\s\S]*1 scan findings[\s\S]*8 duplicate lines[\s\S]*Tidy this file/);
  assert.match(html, /<summary>1 check is fine/);
  assert.match(html, /data-guide/);
  assert.equal(html.split('class="machine-time hint">')[1].split('</div>')[0].match(/<span>/g)?.length, 5);
  const waiting = html.split('<h2>Waiting</h2>')[1].split('</section>')[0];
  assert.ok(waiting.includes('<ul class="rows flat machine-rows machine-queue">'));
  assert.match(waiting, /<div class="row-actions"><span class="hint">At the front<\/span><\/div>/);
  assert.match(waiting, /<div class="row-actions"><button [^>]*data-machine-front="next"[^>]*>Move to front<\/button><\/div>/);
  for (const text of ['role="status">Foreman could not measure the Mac. Process list timed out.', 'CPU in use over the last minute: 10%', 'It has held 511 threads for at least 10 minutes.', 'One-minute load average: 60', 'Foreman itself', 'href="/t/guide-0001"', '1.5 of about 2 min', 'Move to front',
    'Allowed share', 'Everything else', 'data-reading', '40%', 'All task slots were in use',
    'Field Guide', 'Test files at once', '<p class="hint" role="status">The cache needs attention.</p>', (600000).toLocaleString(),
    'fseventsd', '95% of one CPU core', `${(4.3).toLocaleString()} GB before and ${(1.1).toLocaleString()} GB after`, '<details class="adv"><summary>System process readings']) assert.ok(html.includes(text), text);
});

test('Machine groups waiting tasks once and keeps extra tasks and conflict files behind disclosures', () => {
  const waiting = Array.from({ length: 9 }, (_, i) => ({
    id: String(i), task: `guide-100${i}`, project: 'guide', label: `Job ${i}`, kind: 'test',
    reason: 'Waiting for guide-9999: both change shared.ts.', waiting: true, at: 0,
  }));
  const html = renderMachine({
    now: 0, waiting: [...waiting, { ...waiting[0], id: 'duplicate', kind: 'typecheck' }],
    task_titles: { 'guide-9999': 'Update the guide', 'guide-1000': 'First waiting task' },
    history: { from: 0, now: 0, points: [], changes: [], waiting: [], utilization: null },
  });
  assert.match(html, /Waiting for another task to finish \(9\)/);
  assert.equal((html.match(/href="\/t\/guide-1000"/g) || []).length, 1);
  assert.match(html, /First waiting task<\/a>/);
  assert.match(html, /After <a href="\/t\/guide-9999">Update the guide<\/a>/);
  assert.match(html, /id="waiting-task-guide-1000"><summary>Details<\/summary>\s*<p>shared\.ts<\/p>/);
  assert.match(html, /<details class="adv" id="waiting-group-[^"]+"><summary>Show 4 more<\/summary>/);
});

test('Machine leads with current load and links the running task title', () => {
  const usage = { jobs: 2, server: 0.2, other: 6.4, total: 8.6 };
  const job = { id: 'running', label: 'guide-1234 Tests', task: 'guide-1234', project: 'guide',
    kind: 'test', at: 0, cores: 2, bytes: 1024, waiting: false, reason: '' };
  const html = renderMachine({ now: 0, task_titles: { 'guide-1234': 'Check the guide' },
    reading: { at: 0, logicalCores: 10, totalMemoryBytes: 4096, cores: usage, memory: usage,
      ownerActive: true, allowed: { cores: 9, memoryBytes: 4096 } },
    running: [job], waiting: [{ ...job, id: 'waiting', waiting: true, reason: 'Waiting for the Mac to calm down before starting tests' }],
    history: { from: 0, now: 0, points: [], changes: [], waiting: [], utilization: null },
  });
  assert.match(html, /Now[^<]*<span[^>]*><\/span><\/h2><p>Busy: other apps are using 6\.4 of 10 cores, and 1 Foreman job is waiting\.<\/p>/);
  assert.match(html, /<h2>Running<\/h2>[\s\S]*?<a href="\/t\/guide-1234">Check the guide<\/a> <span class="hint">guide-1234<\/span> <span>Tests<\/span>/);
});

test('Machine links blocker titles and groups landing limits by project', () => {
  const reasons = ['Waiting for Try it to start for guide-9999', 'Waiting for the test copy for guide-9999 to stop.',
    'Waiting for the landing tests for guide-9999 to finish.', 'Waiting for a build for guide-9999 to release its shared resources.',
    'Waiting its turn: Build for guide-9999 is ahead for the shared build folder.',
    'Waiting: 1 task is built and not yet landed, and the limit is 1.',
    'Waiting: 2 tasks are built and not yet landed, and the limit is 2.'];
  const html = renderMachine({ now: 0, waiting: reasons.map((reason, i) => ({
    id: String(i), task: `guide-100${i}`, project: i === 6 ? 'atlas' : 'guide', label: 'Tests',
    kind: 'test', at: 0, waiting: true, reason,
  })), task_titles: { 'guide-9999': 'Update the guide' },
    projects: [{ id: 'guide', name: 'Field Guide' }, { id: 'atlas', name: 'Atlas' }],
    history: { from: 0, now: 0, points: [], changes: [], waiting: [], utilization: null } });
  assert.match(html, /Waiting for another task to finish \(5\)/);
  assert.equal([...html.matchAll(/After <a href="\/t\/guide-9999">Update the guide<\/a>/g)].length, 5);
  assert.match(html, /Waiting for a landing slot \(1\) for Field Guide<\/h3>\s*<p class="hint">1 built task has yet to land\. The limit is 1 task\./);
  assert.match(html, /Waiting for a landing slot \(1\) for Atlas<\/h3>\s*<p class="hint">2 built tasks have yet to land\. The limit is 2 tasks\./);
});

test('Machine uses the full open Try it wait as a heading even when the title contains a task number', () => {
  const reason = 'Waiting for your open Try it of Develop for guide-9999 on iPhone Duo. Stop it to start this one.';
  const html = renderMachine({ now: 0, waiting: [{ id: 'waiting', task: 'guide-1000', project: 'guide', label: 'Try it',
    kind: 'build', at: 0, waiting: true, reason }],
    history: { from: 0, now: 0, points: [], changes: [], waiting: [], utilization: null } });
  assert.ok(html.includes(`<h3 class="prose">${reason} (1)</h3>`));
  assert.doesNotMatch(html, /Waiting for another task to finish|data-try-stop/);
  const usage = { jobs: 0, server: 1, other: 4, total: 5 };
  const history = historySummary([{ at: 0, logicalCores: 8, cores: usage, memory: usage,
    allowed: { cores: 6, memoryBytes: 0 }, pressure: 'normal', freeDiskBytes: 0, ownerActive: true, waiting: [reason] }], minute);
  assert.equal(history.points[0].waits[3], minute);
});

test('Machine shows warning trials and offers silence only for the three cache thresholds', async t => {
  const { store, json } = await fixture(t);
  let now = Date.UTC(2026, 10, 27, 12);
  t.mock.method(Date, 'now', () => now);
  const alerts = new Alerts(store, { async sendForemanNotice() { return false; } }, { now: () => now });
  await alerts.report('cache-indexing', { firing: true, value: 'Indexing allowed', text: 'Spotlight can index the cache.' });
  for (let i = 0; i < 3; i++, now += 86_400_000) {
    await alerts.report('cache-backup', { firing: true, value: 'Included', text: 'Time Machine is backing up the cache.' });
  }
  await recordLearnedRule(store, runAloneRule, 'example.test.ts', 'Would run alone: example.test.ts.');
  const page = async () => {
    const response = await json('/api/machine/page');
    assert.equal(response.status, 200);
    return renderMachine(response.data);
  };
  const act = (id: string, action: string) => json('/api/alerts', 'POST', { id, action });
  const html = await page();
  for (const text of ['Warnings and limits', 'In trial since', 'Needs your look</span> Fired on 3 days', '<div>Always sends</div>',
    'Limit 25 GB', 'Fired: <time title="', '1 day ago</time>', '<summary>How warnings work</summary>', 'class="rows flat machine-rows"', '<details class="adv"><summary>Trial message for Spotlight can index the cache',
    'Looks right, allow messages']) assert.ok(html.includes(text), text);
  assert.deepEqual([...html.matchAll(/data-alert-id="([^"]+)" data-alert-action="silence" aria-pressed="false"/g)].map(match => match[1]),
    ['cache-backup', 'cache-indexing', 'cache-size']);
  assert.match(html, /data-alert-id="learned-run-alone" data-alert-action="seen" aria-label="Looks right, use it for Learned rule: tests that run alone"/);
  assert.equal((await act(runAloneRule, 'seen')).status, 200);
  assert.match(await page(), /<strong class="t">Learned rule: tests that run alone<\/strong>(?:(?!<\/li>)[\s\S])*?<div>In use<\/div>/);
  assert.deepEqual(await act('scheduler-idle', 'silence'), { status: 400, data: { error: 'Safety alarms cannot be silenced.' } });
  assert.equal((await act('cache-indexing', 'seen')).status, 200);
  assert.match(await page(), /Can send messages/);
  assert.equal((await act('cache-indexing', 'silence')).status, 200);
  assert.match(await page(), /data-alert-id="cache-indexing" data-alert-action="unsilence" aria-pressed="true"/);
  assert.equal((await act('cache-indexing', 'unsilence')).status, 200);
  assert.match(await page(), /data-alert-id="cache-indexing" data-alert-action="silence" aria-pressed="false"/);
});

test('Machine history keeps minute peaks and idle waits while using raw readings for totals', () => {
  const start = Date.UTC(2026, 10, 27, 12);
  const reading = (offset: number, jobs: number, server: number, allowed: number, waiting: string[] = []) => {
    const usage = { jobs, server, other: 0, total: jobs + server };
    return { at: start + offset, logicalCores: 10, cores: usage, memory: usage, pressure: 'normal' as const,
      freeDiskBytes: 1024, ownerActive: true, allowed: { cores: allowed, memoryBytes: 1024 }, waiting };
  };
  const summary = historySummary([
    reading(5_000, 3.14159, 0.1234, 4.567),
    reading(10_000, 0, 0.3456, 6.543, ['Slots full']),
    reading(15_000, 2, 0.2, 5),
    reading(115_000, 0.5, 0.1, 3.678),
  ], start + 120_000);

  assert.deepEqual(summary.points.map(p => [p.at - start, p.elapsed, p.waited, p.reasons]), [
    [5000, 55000, 5000, ['Slots full']], [60000, 60000, 0, []],
  ]);
  assert.equal(summary.points[0].used, (5000 * 3.14159 + 45000 * 2) / 55000);
  assert.deepEqual(summary.waiting, [['Slots full', 5000]]);
  const overview = historySummary([
    reading(0, 1, 0, 2), reading(10_000, 3, 0, 4),
  ], start + 30_000, 900_000);
  assert.equal(overview.points.length, 1);
  assert.equal(overview.points[0].used, 7 / 3);
  assert.equal(overview.points[0].allowed, 10 / 3);
  const utilization = (3.14159 + 12 * 2 + 0.5) / (4.567 + 6.543 + 12 * 5 + 3.678);
  assert.ok(summary.utilization !== null && Math.abs(summary.utilization - utilization) < 1e-12);
});

test('Machine chart bands and range summary distinguish scheduler wait messages', () => {
  const reasons = ['Waiting for the Mac to calm down before starting tests (load is high)',
    'Waiting for app-0002: both change src/upload.ts.', 'Starts after app-0003.',
    'Waiting for build to release its shared resources.', 'Waiting for the release to finish uploading'];
  const usage = { jobs: 0, server: 1, other: 4, total: 5 };
  const now = 600_000;
  const samples = reasons.map((reason, i) => ({
    at: i * 60000, logicalCores: 8, cores: usage, memory: usage, allowed: { cores: i + 1, memoryBytes: 0 },
    pressure: 'normal' as const, freeDiskBytes: 0, ownerActive: true,
    waiting: i === 2 ? [] : [reason], tasks: [{ id: 'app-0001', reason }],
  }));
  const history = historySummary(samples, now);
  assert.deepEqual(history.points.map(p => p.waits.indexOf(60000)), [0, 1, 2, 3, 4]);
  const page = (range: number[]) => chart(history, 8, { range });
  const html = page([0, now]);
  for (const token of ['pc-plum', 'pc-rose', 'wait-sky', 'wait-indigo', 'soft']) {
    assert.ok(html.includes(`Z" fill="var(--${token})"`));
  }
  assert.match(html, /H[\d.]+ V[\d.]+H/);
  assert.doesNotMatch(html, /data-series|A release was running/);
  assert.match(html, /The Mac was busy.*Another task was changing the same files.*Another task had to land first.*Tests or a shared tool were in use.*Other<\/span><strong>1 min/);
  const zoom = page([90000, 120000]);
  assert.match(zoom, /Another task was changing the same files<\/span><strong>30 sec/);
  assert.equal(zoom.match(/<li>/g)?.length, 1);
  const repeated = historySummary([samples[0], { ...samples[0], at: 60000 }], now);
  const strip = chart(repeated, 8, { range: [0, 120000] });
  assert.equal(strip.match(/fill="var\(--pc-plum\)"/g)?.length, 1);
});

function inspectWaits(tasks: { id: string, reason: string }[]) {
  const usage = { jobs: 0, server: 1, other: 4, total: 5 };
  const history = historySummary(tasks.map((task, i) => ({
    at: i * 2000, logicalCores: 10, cores: usage, memory: usage, allowed: { cores: 5, memoryBytes: 0 },
    pressure: 'normal' as const, freeDiskBytes: 0, ownerActive: true, tasks: [task], waiting: [task.reason],
  })), 60000);
  const detail = { innerHTML: '' };
  const svg = { querySelector: () => ({ setAttribute() {} }) };
  const figure = { querySelector: (selector: string) => selector === 'svg' ? svg : detail };
  bindChart({ querySelector: () => figure }, { history: { ...history, titles: { a: 'Edit guide', b: 'Fix links' } } }, { at: 0 });
  return detail.innerHTML;
}

test('Machine combines repeated calm Mac readings into one load range', () => {
  const html = inspectWaits(Array.from({ length: 21 }, (_, i) => ({
    id: 'a', reason: `Waiting for the Mac to calm down before starting tests (load ${20 + i / 5} on 10 cores).`,
  })));
  assert.match(html, /Mac was busy, load 20 to 24/);
  assert.equal(html.match(/load /g)?.length, 1);
  assert.doesNotMatch(html, /\.\.|calm down/);
});

test('Machine groups reserved resources across jobs and labels other waits', () => {
  const html = inspectWaits([
    'saving cores for a Try it or release job (5ecdfe34-5eb5-48d7-9155-9c578f66df9a)',
    'saving cores for a Try it or release job (abcdef12-3456-4789-abcd-123456789abc)',
    'Waiting for another landing on this branch.',
    'Waiting for available resources.',
    'Task slots are full.',
  ].map(reason => ({ id: 'a', reason })));
  assert.equal(html.match(/Other wait: reserved resources/g)?.length, 1);
  assert.doesNotMatch(html, /5ecdfe34|abcdef12/);
  const [visible, more] = html.split('<details class="adv"><summary>Show all</summary>');
  assert.match(visible, /All task slots were in use.*reserved resources.*Other wait: another landing on this branch/);
  assert.match(more, /Other wait: available resources/);
});

test('Machine groups shared file waits with linked task titles', () => {
  const html = inspectWaits(['a', 'b'].map(id => ({ id, reason: 'Waiting for c: both change README.md.' })));
  assert.match(html, /Another task was changing the same files: README.md \(2 tasks\)/);
  assert.equal(html.match(/README.md/g)?.length, 1);
  assert.ok(html.includes('href="/t/a">Edit guide</a>') && html.includes('href="/t/b">Fix links</a>'));
});

test('Machine chart uses one-minute buckets only when zoomed under two hours', () => {
  const minute = 60_000;
  const now = 1440 * minute;
  const usage = { jobs: 1, server: 0, other: 0, total: 1 };
  const samples = [0, minute].map(at => ({
    at, cores: usage, memory: usage, logicalCores: 8, allowed: { cores: 2, memoryBytes: 0 },
    pressure: 'normal' as const, freeDiskBytes: 0, ownerActive: true,
  }));
  const history = { ...historySummary(samples, now), overview: historySummary(samples, now, 15 * minute).points };
  const bars = (range?: [number, number]) =>
    (chart(history, 8, { range }).match(/<path d="([^"]*)" fill="var\(--pc-teal\)"/)?.[1].match(/Z/g) ?? []).length;
  assert.equal(bars(), 1);
  assert.equal(bars([0, 120 * minute]), 1);
  assert.equal(bars([0, 120 * minute - 1]), 2);
});

test('Machine chart inspects linked tasks and process groups and moves the guide across zoomed ranges', () => {
  const day = 86400000;
  const point = { at: 0, elapsed: 60000, used: 1, server: 2, other: 3, allowed: 4, load: 5,
    waited: 60000, waitingOther: 180000, waits: [0,60000,0,0], reasons: [],
    tasks: [{ id: 'app-0001', reason: null }, { id: 'app-0002', reason: 'Waiting for app-0001: both change chart.js.' }],
    groups: { 'Owner apps': { cores: 3 } } };
  const history = { from: 0, now: day, titles: { 'app-0001': 'Chart', 'app-0002': 'Labels' }, points: [point, { ...point, at: 60000 }] };
  const state = { at: 0, range: undefined, hidden: new Set() };
  const detail = { innerHTML: '' };
  const svg: Record<string, Function> = { querySelector: () => ({ setAttribute() {} }), getBoundingClientRect: () => ({ left: 0, width: 100 }),
    setPointerCapture() {}, focus() {} };
  const figure: Record<string, Function> = { querySelector: (selector: string) => selector === 'svg' ? svg : detail };
  const content = { querySelector: (selector: string) => selector === '.machine-chart' ? figure : svg };
  bindChart(content, { history }, state);
  svg.onpointerdown({ clientX: 0, pointerId: 1 });
  for (const text of ['Foreman 3 cores', 'Everything else 3 cores', 'Allowed share 4 cores',
    'Load average 5', 'href="/t/app-0001">Chart</a>', 'href="/t/app-0002">Labels</a>', 'chart.js',
    'Owner apps 3 cores']) assert.ok(detail.innerHTML.includes(text), text);
  svg.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(state.at, day / 100);
  bindChart(content, { history }, state);
  svg.onpointerup({ clientX: 5 });
  assert.deepEqual(state.range, [0, day / 20]);
  svg.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(state.at, day / 100 - 60000);
  figure.onclick({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  assert.equal(state.range, undefined);
});

test('Machine loads history on open and only once per minute during five-second refreshes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    requests.push(path);
    return Response.json({ now: 0, history: { points: [], waiting: [], changes: [] }, reading_error: `Sample ${requests.length}` });
  });
  const detail = { id: 'machine-cache', open: true };
  const summary = { parentElement: detail, matches: (selector: string) => selector === 'summary',
    focus() { document.activeElement = summary; } };
  const document = { getElementById: () => root, activeElement: summary as object | null,
    addEventListener() {}, removeEventListener() {} };
  const link = () => ({ tagName: 'A', matches: () => false, getAttribute: () => '/t/app-0001',
    focus() { document.activeElement = this; } });
  const running = link(), reading = link();
  const root = { isConnected: true, dataset: {}, addEventListener() {}, contains: (el: object) => !!el,
    querySelector: (selector: string) => selector === '.machine-chart' ? null : root,
    querySelectorAll: (selector: string) => selector.startsWith('details') ? [detail] : [summary, running, reading] };
  Object.assign(globalThis, { document });
  let rendered = '';
  const page = { ...machine, patch(_content: unknown, html: string) {
    rendered = html;
    detail.open = false;
    document.activeElement = null;
  } };
  t.after(() => { page.unmount(); Reflect.deleteProperty(globalThis, 'document'); });

  await page.load();
  const full = '/api/machine/page';
  assert.deepEqual(requests, [full]);
  for (let tick = 1; tick <= 24; tick++) {
    if (tick === 2) reading.focus();
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(rendered.includes(`Sample ${tick + 1}`));
    assert.equal(detail.open, true);
    assert.equal(document.activeElement, tick === 1 ? summary : reading);
    assert.equal(requests.length, tick + 1);
    assert.equal(requests[tick], tick % 12 === 0 ? full : full + '?refresh=live');
  }
});

test('Machine regular refresh omits history', async t => {
  const { json } = await fixture(t, undefined, { inMemory: true });
  const { status, data } = await json('/api/machine/page?refresh=live');
  assert.equal(status, 200);
  assert.ok(!('history' in data));
  assert.ok(Array.isArray(data.running) && Array.isArray(data.waiting));
});

test('Machine page shows learned provider levels', async t => {
  const { store, json } = await fixture(t);
  const { status, data: modern } = await json('/api/machine/page');
  assert.equal(status, 200);
  assert.deepEqual(modern.provider_levels.map(({ agent, level }: { agent: string; level: number | null }) => ({ agent, level })), [
    { agent: 'claude', level: null }, { agent: 'codex', level: null },
  ]);
  assert.match(renderMachine(modern), /Agent turns[\s\S]*Claude[\s\S]*0 running\.[\s\S]*Codex/);
});

test('Machine readings fold older minutes and keep recent rows, test process groups and wait time', () => {
  const minute = 60_000;
  const now = 8 * 1440 * minute;
  const start = now - 121 * minute;
  const reading = (at: number, jobs: number) => {
    const usage = { jobs, server: 0, other: 0, total: jobs };
    return { at, logicalCores: 8, cores: usage, memory: usage, allowed: { cores: 4, memoryBytes: 0 },
      pressure: 'normal' as const, freeDiskBytes: 0, ownerActive: true };
  };
  const raw = reading(now - 1000, 2);
  const wait = 'Waiting for the Mac to calm down before starting tests';
  const folded = foldMachineReadings([
    reading(0, 9),
    { ...reading(start, 1), waiting: [wait], tasks: [{ id: 'app-0001', reason: wait }],
      processGroups: { 'Owner apps': { count: 2, cores: 3 } } },
    reading(start + 15_000, 3), reading(start + minute, 2), raw,
  ], now);
  assert.equal(folded.length, 3);
  assert.equal(folded[0].cores.jobs, 2.5);
  assert.deepEqual(folded[0].waitTimes, { [wait]: 15000 });
  assert.deepEqual(folded[0].processGroups, { 'Owner apps': { count: 2, cores: 3 } });
  assert.deepEqual(folded[0].tasks, [{ id: 'app-0001', reason: wait }]);
  assert.equal(folded.at(-1), raw);
  assert.equal(historySummary(folded, now).points[0].waited, 15000);
  const waitingOnly = foldMachineReadings([{ ...reading(start, 0), waiting: [wait] }, raw], now);
  assert.equal(waitingOnly[0].elapsed, minute);
  assert.equal(historySummary(waitingOnly, now).utilization, 2000 / (4 * (minute + 1000)));
});
