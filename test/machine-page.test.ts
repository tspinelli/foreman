import assert from 'node:assert/strict';
import test from 'node:test';
import { Alerts } from '../src/server/alerts.ts';
import { historySummary } from '../src/server/machine-page.ts';
import { bindChart, chart, renderMachine } from '../src/ui/page-machine.js';
import { recordLearnedRule, runAloneRule } from '../src/worker/learned-rules.ts';
import { fixture } from './server-fixture.ts';

test('Machine renders Mac readings, jobs and history', () => {
  const now = Date.UTC(2026, 10, 27, 12);
  const usage = { jobs: 2, server: 0.2, other: 1, total: 3.2 };
  const job = { id: 'job', task: 'guide-0001', kind: 'code', project: 'guide', at: now - 90000, cores: 2, bytes: 1024 ** 3 };
  const point = { at: now - 30000, used: 2, allowed: 5, server: 0.2, idle: false };
  const html = renderMachine({
    now, reading_error: 'Foreman could not measure the Mac. Process list timed out.', cpu_percent: 10, load_one: 60, reading: { logicalCores: 10, totalMemoryBytes: 8 * 1024 ** 3, cores: usage, memory: usage, ownerActive: true, allowed: { cores: 5, memoryBytes: 4 * 1024 ** 3 } },
    cache: { files: 600000, processes: [{ name: 'fseventsd', cpu: 95, bytes: 3 * 1024 ** 3 }], warning: 'The cache needs attention.' },
    prepared_pruning: [{ project: 'Field Guide', before: 4 * 1024 ** 3, after: 1024 ** 3, at: now }],
    running: [job], waiting: [{ ...job, label: 'First job', waiting: true, front: true, reason: 'Waiting for resources.' },
      { ...job, id: 'next', label: 'Next job', waiting: true, reason: 'Waiting for another job.' }],
    history: { from: now - 86400000, now, utilization: 0.4, waiting: [['Task slots are full.', 30000]],
      points: [point, { ...point, at: now, used: 0, idle: true }], changes: [{ at: now, limit: 'test_files_at_once', before: 2, after: 3 }] },
    costs: [{ project: 'guide', kind: 'code', samples: 5, usualSeconds: 120, measured: { cores: 2, memory: 1 } }],
    projects: [{ id: 'guide', name: 'Field Guide' }],
    file_sizes: [{ file: 'src/ui/styles.css', size: 92558, growth: 5000, suggest: true, can_tidy: true, findings: ["Line 10: 8 duplicate lines with src/ui/other.js at line 2."] }],
  });

  assert.equal((html.match(/<line x1=/g) || []).length, 2);
  assert.ok(html.indexOf('<h2>Running') < html.indexOf('<h2>Waiting'));
  assert.match(html, /Largest source files[\s\S]*14 days[\s\S]*src\/ui\/styles\.css[\s\S]*\+5\D?000 bytes\.[\s\S]*1 scan findings[\s\S]*8 duplicate lines[\s\S]*Tidy this file/);
  assert.match(html, /<summary>All clear. No warnings recorded./);
  assert.match(html, /data-guide/);
  assert.equal(html.split('class="machine-time hint">')[1].split('</div>')[0].match(/<span>/g)?.length, 5);
  const waiting = html.split('<h2>Waiting</h2>')[1].split('</section>')[0];
  assert.ok(waiting.includes('<ul class="rows flat cols">'));
  assert.match(waiting, /<div class="row-actions"><span class="hint">At the front<\/span><\/div>/);
  assert.match(waiting, /<div class="row-actions"><button [^>]*data-machine-front="next"[^>]*>Move to front<\/button><\/div>/);
  for (const text of ['role="status">Foreman could not measure the Mac. Process list timed out.', 'CPU in use: 10%', 'One-minute load average: 60', 'Foreman itself', 'href="/t/guide-0001"', '1.5 of about 2 min', 'Move to front',
    'data-series="3"', 'data-series="1"', 'data-reading', '40%', 'Task slots are full.',
    'Field Guide', 'Test files at once', '<p class="hint" role="status">The cache needs attention.</p>', (600000).toLocaleString(),
    'fseventsd', '95% of one CPU core', `${(4.3).toLocaleString()} GB before and ${(1.1).toLocaleString()} GB after`, '<details class="adv"><summary>System process readings']) assert.ok(html.includes(text), text);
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
    'Limit 25 GB', 'Fired: <time title="', '1 day ago</time>', 'Sent:', '<summary>How warnings work</summary>', 'class="rows flat cols"', '<details class="adv"><summary>Trial message for Spotlight can index the cache',
    'Looks right, allow messages', 'Last seen: Never']) assert.ok(html.includes(text), text);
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
    [5000, 55000, 5000, ['Slots full']], [60000, 15000, 0, []], [115000, 5000, 0, []],
  ]);
  assert.equal(summary.points[0].used, (5000 * 3.14159 + 45000 * 2) / 55000);
  assert.deepEqual(summary.waiting, [['Slots full', 5000]]);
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
  assert.deepEqual(history.points.map(p => p.waits.indexOf(60000)), [0, 1, 2, 3, 3]);
  const page = (range: number[]) => chart(history, 8, { range });
  const html = page([0, now]);
  for (const token of ['pc-sage', 'pc-rose', 'pc-moss', 'soft']) {
    assert.ok(html.includes(`Z" fill="var(--${token})"`));
  }
  assert.match(html, /H[\d.]+ V[\d.]+H/);
  assert.match(html, /Work waited 5 min, most often for other reasons, and other apps used 4 cores/);
  assert.match(page([90000, 120000]), /Work waited 30 sec, most often for a shared file/);
});

test('Machine chart inspects linked tasks and process groups and moves the guide across zoomed ranges', () => {
  const day = 86400000;
  const point = { at: 0, elapsed: 60000, used: 1, server: 2, other: 3, allowed: 4, load: 5,
    waited: 60000, waitingOther: 180000, waits: [0,60000,0,0], reasons: [],
    tasks: [{ id: 'app-0001', reason: null }, { id: 'app-0002', reason: 'Waiting for app-0001: both change chart.js.' }],
    groups: { 'Owner apps': { cores: 3 } } };
  const history = { from: 0, now: day, points: [point, { ...point, at: 60000 }] };
  const state = { at: 0, range: undefined, hidden: new Set() };
  const detail = { innerHTML: '' };
  const svg: Record<string, Function> = { querySelector: () => ({ setAttribute() {} }), getBoundingClientRect: () => ({ left: 0, width: 100 }),
    setPointerCapture() {}, focus() {} };
  const figure: Record<string, Function> = { querySelector: (selector: string) => selector === 'svg' ? svg : detail };
  const content = { querySelector: (selector: string) => selector === '.machine-chart' ? figure : svg };
  bindChart(content, { history }, state);
  svg.onpointerdown({ clientX: 0, pointerId: 1 });
  for (const text of ['Foreman’s jobs 1 cores', 'Foreman itself 2 cores', 'Everything else 3 cores', 'Allowed share 4 cores',
    'Load average 5', 'href="/t/app-0001">app-0001</a> running', 'href="/t/app-0002">app-0002</a> waiting: Waiting for',
    'Owner apps 3 cores']) assert.ok(detail.innerHTML.includes(text), text);
  svg.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(state.at, day / 100);
  svg.onpointerup({ clientX: 5 });
  assert.deepEqual(state.range, [0, day / 20]);
  svg.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(state.at, day / 100 - 60000);
  figure.onclick({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  assert.equal(state.range, undefined);
});

test('Machine page shows learned provider levels', async t => {
  const { store, json } = await fixture(t);
  const { status, data: modern } = await json('/api/machine/page');
  assert.equal(status, 200);
  assert.deepEqual(modern.provider_levels.map(({ agent, level }: { agent: string; level: number | null }) => ({ agent, level })), [
    { agent: 'claude', level: null }, { agent: 'codex', level: null },
  ]);
  assert.match(renderMachine(modern), /Agent turns[\s\S]*Claude[\s\S]*No learned limit for this hour[\s\S]*Codex/);
});
