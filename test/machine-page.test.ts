import assert from 'node:assert/strict';
import test from 'node:test';
import { Alerts } from '../src/server/alerts.ts';
import { historySummary } from '../src/server/machine-page.ts';
import { renderMachine } from '../src/ui/page-machine.js';
import { recordLearnedRule, runAloneRule } from '../src/worker/learned-rules.ts';
import { shadowJob, shadowReading } from '../src/worker/scheduler-shadow.ts';
import { fixture } from './server-fixture.ts';

test('Machine renders Mac readings, jobs, history, and the shadow comparison', () => {
  const now = Date.UTC(2026, 10, 27, 12);
  const usage = { jobs: 2, server: 0.2, other: 1, total: 3.2 };
  const job = { id: 'job', task: 'guide-0001', kind: 'code', project: 'guide', at: now - 90000, cores: 2, bytes: 1024 ** 3 };
  const point = { at: now - 30000, used: 2, allowed: 5, server: 0.2, idle: false };
  const html = renderMachine({
    now, reading_error: 'Foreman could not measure the Mac. Process list timed out.', cpu_percent: 10, load_one: 60, reading: { logicalCores: 10, cores: usage, memory: usage, ownerActive: true, allowed: { cores: 5, memoryBytes: 4 * 1024 ** 3 } },
    cache: { files: 600000, processes: [{ name: 'fseventsd', cpu: 95, bytes: 3 * 1024 ** 3 }], warning: 'The cache needs attention.' },
    prepared_pruning: [{ project: 'Field Guide', before: 4 * 1024 ** 3, after: 1024 ** 3, at: now }],
    running: [job], waiting: [{ ...job, reason: 'Waiting for another job.' }],
    history: { from: now - 86400000, now, utilization: 0.4, waiting: [['Task slots are full.', 30000]],
      points: [point, { ...point, at: now, used: 0, idle: true }], changes: [{ at: now, limit: 'concurrency', before: 2, after: 3 }] },
    shadow: { days: [{ date: '2026-11-27', old: { waiting_ms: 60000 }, shadow: { waiting_ms: 0 },
      starts: [{ job: 'Coding job', sooner_ms: 60000, old_at: now }],
      unsafe: [{ reason: 'Core budget exceeded.', at: now }] }] },
    costs: [{ project: 'guide', kind: 'code', samples: 5, usualSeconds: 120, measured: { cores: 2, memory: 1 } }],
    projects: [{ id: 'guide', name: 'Field Guide' }],
  });

  for (const text of ['role="status">Foreman could not measure the Mac. Process list timed out.', '<dt>CPU in use</dt><dd>10%</dd>', '<dt>One-minute load average</dt><dd>60</dd>', 'Foreman itself', 'href="/t/guide-0001"', 'Usual time: 2 min', 'Move to front',
    'class="machine-allowed"', 'class="machine-server"', '<circle', '40%', 'Task slots are full.', '1 min sooner in shadow',
    'Core budget exceeded.', 'Field Guide', 'Tasks at once', 'The cache needs attention.', (600000).toLocaleString(),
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
  for (const text of ['Warnings and limits', 'Being tried out since', 'Needs your look: fired on 3 days', 'Sends at once, cannot be silenced',
    'Limit 25 GB', 'Last fired:', 'Last sent:', '<details class="adv"><summary>Trial message for Spotlight can index the cache',
    'Looks right, allow messages', 'Last seen: Never']) assert.ok(html.includes(text), text);
  assert.deepEqual([...html.matchAll(/data-alert-id="([^"]+)" data-alert-action="silence" aria-pressed="false"/g)].map(match => match[1]),
    ['cache-backup', 'cache-indexing', 'cache-size']);
  assert.match(html, /data-alert-id="learned-run-alone" data-alert-action="seen" aria-label="Looks right, use it for Learned rule: tests that run alone"/);
  assert.equal((await act(runAloneRule, 'seen')).status, 200);
  assert.match(await page(), /<strong>Learned rule: tests that run alone<\/strong>[\s\S]*?<p class="hint">In use\.<\/p>/);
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

  assert.deepEqual(summary.points, [
    { at: start, used: 3.14, allowed: 4.57, server: 0.35, idle: true, gap: false },
    { at: start + 60_000, used: 0.5, allowed: 3.68, server: 0.1, idle: false, gap: true },
  ]);
  assert.deepEqual(summary.waiting, [['Slots full', 5000]]);
  const utilization = (3.14159 + 12 * 2 + 0.5) / (4.567 + 6.543 + 12 * 5 + 3.678);
  assert.ok(summary.utilization !== null && Math.abs(summary.utilization - utilization) < 1e-12);
});

test('Machine page reuses the shadow comparison between live polls', async t => {
  const { store, json } = await fixture(t);
  let now = Date.UTC(2026, 10, 27, 12);
  t.mock.method(Date, 'now', () => now);
  const budget = { cores: 2, memory: 4 };
  for (const day of [2, 1, 0]) shadowReading(store, budget, now - day * 86_400_000);
  const page = async () => {
    const response = await json('/api/machine/page');
    assert.equal(response.status, 200);
    return response.data;
  };

  const first = await page();
  assert.equal(first.shadow.days.length, 2);
  assert.equal(first.shadow.days.at(-1).decisions, 0);
  now += 5000;
  const observe = shadowJob(store, 'Demo check', () => ({ cores: 1, memory: 1, rank: 2 }));
  observe('start', 'Admitted');
  const live = await page();
  assert.equal(live.now, now);
  assert.deepEqual(live.shadow, first.shadow);

  now += 55_000;
  assert.equal((await page()).shadow.days.at(-1).decisions, 1);
  await store.writeSettings({ ...await store.readSettings(), scheduler_shadow: false });
  assert.equal((await page()).shadow, null);
  await store.writeSettings({ ...await store.readSettings(), scheduler: 'new' });
  const modern = await page();
  assert.deepEqual(modern.provider_levels.map(({ agent, level }) => ({ agent, level })), [
    { agent: 'claude', level: null }, { agent: 'codex', level: null },
  ]);
  assert.match(renderMachine(modern), /Agent turns[\s\S]*Claude[\s\S]*No learned limit for this hour[\s\S]*Codex/);
});
