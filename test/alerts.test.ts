import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { Alerts } from '../src/server/alerts.ts';
import { cacheSizeSample } from '../src/server/cache-health.ts';
import { fixture } from './context-fixture.ts';

const day = 86_400_000;
const firing = { firing: true, ...cacheSizeSample([{ name: 'builds', bytes: 26e9 }]) };
const clear = { firing: false, value: 'Clear' };
const row = async (alerts: Alerts, id: string) => (await alerts.view()).find(warning => warning.id === id)!;

async function setup(t: test.TestContext) {
  const { store } = await fixture(t);
  let now = new Date(2026, 10, 27, 12).getTime();
  const sent: { project: string; text: string }[] = [];
  const telegram = { async sendForemanNotice(project: string, text: string) { sent.push({ project, text }); return true; } };
  const create = () => new Alerts(store, telegram, { now: () => now, destinations: async () => new Map([['chat', 'demo']]) });
  return { store, alerts: create(), create, sent, advance: (ms: number) => { now += ms; } };
}

test('a trial records what it would send, adds a board link, and removes the old cache history', async t => {
  const { store, alerts, sent } = await setup(t);
  const legacy = await store.path('cache-warnings.json');
  const legacyProviders = await store.path('provider-notices.json');
  await writeFile(legacy, '{}');
  await writeFile(legacyProviders, '{}');
  await alerts.report('cache-size', firing);
  assert.deepEqual(sent, []);
  const warning = await row(alerts, 'cache-size');
  assert.equal(warning.value, '26.0 GB');
  assert.equal(warning.trial?.count, 1);
  assert.match(warning.trial?.text ?? '', /26\.0 GB.*builds.*cleans up prepared files automatically/);
  assert.deepEqual(await alerts.notices(), [{ kind: 'machine', text: '1 warning being tried out has fired: Cache size', href: '/machine' }]);
  await assert.rejects(readFile(legacy), { code: 'ENOENT' });
  await assert.rejects(readFile(legacyProviders), { code: 'ENOENT' });
});

test('marking a trial as seen allows one message during a continuing incident', async t => {
  const { alerts, sent, create, advance } = await setup(t);
  await alerts.report('cache-size', firing);
  await alerts.act('cache-size', 'seen');
  assert.equal(sent.length, 0);
  await alerts.report('cache-size', firing);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].project, 'demo');
  assert.match(sent[0].text, /Foreman cleans up prepared files automatically\.$/);
  assert.deepEqual(await alerts.notices(), [{ kind: 'machine', text: sent[0].text, href: '/machine' }]);
  const reloaded = create();
  advance(day - 1);
  await reloaded.report('cache-size', { firing: false });
  await reloaded.report('cache-size', firing);
  assert.equal(sent.length, 1);
  assert.equal((await row(reloaded, 'cache-size')).trial?.reason, 'seen');
});

test('the cache-size warning counts only space outside prepared files', () => {
  const prepared = { name: 'prepared', bytes: 30e9 };
  assert.deepEqual(cacheSizeSample([prepared, { name: 'builds', bytes: 25e9 }]), { value: '25.0 GB', text: undefined });
  assert.deepEqual(cacheSizeSample([prepared, { name: 'builds', bytes: 20e9 }, { name: 'logs', bytes: 6e9 }]), {
    value: '26.0 GB', text: 'Foreman’s cache uses 26.0 GB excluding prepared files. The largest part is builds (20.0 GB).',
  });
});

test('a clear report never sends', async t => {
  const { alerts, sent } = await setup(t);
  await alerts.report('scheduler-error', { ...clear, text: 'The scheduler is clear.' });
  assert.deepEqual(sent, []);
  assert.equal((await row(alerts, 'scheduler-error')).lastFiredAt, undefined);
});

test('the first firing after seven quiet days sends unless the trial fired on three days', async t => {
  const { alerts, sent, advance } = await setup(t);
  await alerts.view();
  for (let i = 0; i < 3; i++) {
    await alerts.report('cache-backup', { firing: true, value: 'Included', text: 'Time Machine is backing up the cache.' });
    if (i < 2) advance(day);
  }
  assert.equal((await row(alerts, 'cache-backup')).trial?.days.length, 3);
  assert.deepEqual(await alerts.notices(), [{ kind: 'machine', text: 'Time Machine backs up the cache fired on 3 days while being tried out and needs your look', href: '/machine' }]);
  await alerts.report('cache-size', firing);
  advance(7 * day - 1);
  await alerts.report('cache-backup', clear);
  await alerts.report('cache-size', clear);
  assert.deepEqual(sent, []);
  assert.equal((await row(alerts, 'cache-size')).trial?.endedAt, undefined);
  advance(1);
  await alerts.report('cache-size', firing);
  assert.equal(sent.length, 1);
  assert.equal((await row(alerts, 'cache-size')).trial?.reason, 'quiet');
  assert.equal((await row(alerts, 'cache-backup')).trial?.endedAt, undefined);
});

test('silencing a threshold prevents delivery and silencing a safety alarm is refused', async t => {
  const { alerts, sent } = await setup(t);
  await alerts.act('cache-size', 'seen');
  await alerts.act('cache-size', 'silence');
  await alerts.report('cache-size', firing);
  assert.deepEqual(sent, []);
  await assert.rejects(alerts.act('cleanup-failed', 'silence'), { status: 400, message: 'Safety alarms cannot be silenced.' });
  await alerts.report('cleanup-failed', { firing: true, value: 'Write failed', text: 'Foreman could not finish cleaning up.' });
  assert.equal(sent.length, 1);
});

test('a learned rule records its trial and takes effect without sending messages', async t => {
  const { alerts, sent } = await setup(t);
  const id = 'learned-run-alone';
  const learned = { firing: true, value: 'slow.test.ts', text: 'Would run alone: slow.test.ts.' };
  await alerts.report(id, learned);
  assert.equal(await alerts.inEffect(id), false);
  const warning = await row(alerts, id);
  assert.equal(warning.rule, true);
  assert.equal(warning.canSilence, false);
  assert.equal(warning.trial?.count, 1);
  assert.match(warning.trial?.text ?? '', /Would run alone: slow\.test\.ts\./);
  assert.equal((await alerts.notices())[0]?.text, '1 warning being tried out has fired: Learned rule: tests that run alone');
  await assert.rejects(alerts.act(id, 'silence'), { status: 400, message: 'Learned rules cannot be silenced.' });
  await alerts.act(id, 'seen');
  assert.equal(await alerts.inEffect(id), true);
  await alerts.report(id, learned);
  assert.deepEqual(sent, []);
  assert.deepEqual(await alerts.notices(), []);

  const quiet = await setup(t);
  assert.equal(await quiet.alerts.inEffect(id), false);
  quiet.advance(7 * day);
  assert.equal(await quiet.alerts.inEffect(id), true);
  assert.equal((await row(quiet.create(), id)).trial?.reason, 'quiet');
});

test('a newer warning version starts a fresh trial', async t => {
  const { alerts, create, store, sent, advance } = await setup(t);
  await alerts.report('cache-size', firing);
  await alerts.act('cache-size', 'seen');
  const path = await store.path('alerts.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  saved['cache-size'].version--;
  await writeFile(path, JSON.stringify(saved));

  advance(day);
  const upgraded = create();
  const warning = await row(upgraded, 'cache-size');
  assert.ok(warning.version > saved['cache-size'].version);
  assert.ok(warning.trial!.startedAt > saved['cache-size'].trial.startedAt);
  assert.equal(warning.trial?.endedAt, undefined);
  assert.equal(warning.trial?.count, 0);
  await upgraded.report('cache-size', firing);
  assert.deepEqual(sent, []);
});

test('known and unknown scheduler alarms use the Foreman send method immediately', async t => {
  const { alerts, sent } = await setup(t);
  await alerts.report('scheduler-idle', { firing: true, value: 'Firing', text: 'No jobs have started.' });
  await alerts.report('future-kind', { firing: true, value: 'Firing', text: 'New scheduler alarm.' });
  await alerts.report(undefined, { firing: true, value: 'Firing', text: 'Alarm without a kind.' });
  assert.deepEqual(sent.map(({ text }) => text), [
    'No jobs have started. Open Machine to see what the waiting jobs need.',
    'New scheduler alarm. Nothing to do.',
    'Alarm without a kind. Nothing to do.',
  ]);
  const unknown = (await alerts.view()).find(warning => warning.title === 'New scheduler alarm.')!;
  assert.equal(unknown.canSilence, false);
  assert.equal(unknown.trial, undefined);
  await assert.rejects(alerts.act(unknown.id, 'silence'), { status: 400, message: 'Safety alarms cannot be silenced.' });
});

test('a second worker notice of the same kind sends immediately without a clear', async t => {
  const { alerts, create, sent, advance } = await setup(t);
  const incidents = [
    ['provider-turns', 'Claude has limited agent turns.', 'Codex has limited agent turns.', alerts],
    ['scheduler-error', 'Could not read the budget.', 'Could not check the waiting jobs.', alerts],
    ['future-kind', 'First new scheduler alarm.', 'Second new scheduler alarm.', alerts],
    ['scheduler-idle', 'No jobs have started.', 'No jobs have started after restart.', create()],
  ] as const;
  for (const [kind, first, second, next] of incidents) {
    await alerts.report(kind, { firing: true, value: 'Firing', text: first });
    advance(1_000);
    await next.report(kind, { firing: true, value: 'Firing', text: second });
  }
  assert.deepEqual(sent.map(({ text }) => text),
    incidents.flatMap(([kind, first, second]) => [alerts.message(kind, first), alerts.message(kind, second)]));
});

test('a machine reading recovery sends one line and clears the warning', async t => {
  const { alerts, sent } = await setup(t);
  const text = 'Foreman cannot measure the Mac. Waiting: release check.';
  await alerts.report('machine-reading', { firing: true, value: 'Firing', text });
  const recovery = { ...clear, text: 'Machine readings are back.', recovered: true };
  await alerts.report('machine-reading', recovery);
  await alerts.report('machine-reading', recovery);
  assert.deepEqual(sent.map(({ text }) => text), [
    alerts.message('machine-reading', text),
    'Machine readings are back.',
  ]);
  assert.equal((await row(alerts, 'machine-reading')).firing, false);
});

test('frequent cleanup samples send once a day and a new incident sends immediately', async t => {
  const { alerts, sent, advance } = await setup(t);
  const failure = { firing: true, value: 'Write failed', text: 'Foreman could not finish cleaning up.' };
  await Promise.all(Array.from({ length: 10 }, () => alerts.report('cleanup-failed', failure)));
  advance(day - 1);
  await alerts.report('cleanup-failed', failure);
  assert.equal(sent.length, 1);
  advance(1);
  await alerts.report('cleanup-failed', failure);
  assert.equal(sent.length, 2);
  await alerts.report('cleanup-failed', clear);
  await alerts.report('cleanup-failed', failure);
  assert.equal(sent.length, 3);
});

test('a new outage whose first message fails retries at the next check, even within a day of the last message', async t => {
  const { store } = await fixture(t);
  let now = 0, sent = 0, fail = false;
  const alerts = new Alerts(store, { async sendForemanNotice() {
    if (fail) { fail = false; return false; }
    sent++;
    return true;
  } }, { now: () => now, destinations: async () => new Map([['chat', 'demo']]) });
  const outage = { firing: true, value: 'Unavailable', text: 'Agent unavailable: Codex is turned off.' };
  await alerts.report('provider-codex', outage);
  assert.equal(sent, 1);
  now += 60_000;
  await alerts.report('provider-codex', clear);
  fail = true;
  await alerts.report('provider-codex', outage);
  assert.equal(sent, 1);
  now += 60_000;
  await alerts.report('provider-codex', outage);
  assert.equal(sent, 2);
  await alerts.report('provider-codex', outage);
  assert.equal(sent, 2);
});
