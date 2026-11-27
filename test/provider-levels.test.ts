import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { ForemanStore } from '../src/core/index.ts';
import { ProviderLevels, providerQueued, providerQueueNotices } from '../src/worker/provider-levels.ts';

test('provider limits halve the active level, survive reload by hour, and probe one turn higher', async () => {
  const start = new Date(2026, 10, 27, 12).getTime();
  let now = start;
  let saved: ConstructorParameters<typeof ProviderLevels>[0];
  const clock = () => now;
  const persist = async (data: NonNullable<typeof saved>) => { saved = structuredClone(data); };
  const levels = new ProviderLevels({}, clock, persist);
  const turns = Array.from({ length: 4 }, () => levels.start('claude')!);
  await turns[0]({ limit: {} });
  await turns[1]({ limit: {} });
  assert.equal(levels.view('claude').level, 2);
  assert.equal(levels.start('claude'), undefined);
  assert.equal(levels.view('codex').blocked, false);
  await turns[2]({ succeeded: true });
  await turns[3]({ succeeded: true });

  const reloaded = new ProviderLevels(saved, clock, persist);
  assert.equal(reloaded.view('claude').level, 2);
  now = start + 60 * 60_000;
  assert.equal(reloaded.view('claude').level, null);
  now = start + 15 * 60_000;
  const ordinary = [reloaded.start('claude')!, reloaded.start('claude')!];
  const probe = reloaded.start('claude')!;
  assert.equal(reloaded.start('claude'), undefined);
  await probe({ succeeded: true });
  assert.equal(reloaded.view('claude').level, 3);
  for (const finish of ordinary) await finish({ succeeded: true });
  assert.equal(new ProviderLevels(saved, clock).view('claude').level, 3);

  now += 15 * 60_000;
  const next = Array.from({ length: 4 }, () => reloaded.start('claude')!);
  await next[3]({ limit: {} });
  assert.equal(reloaded.view('claude').level, 2);
  for (const finish of next.slice(0, 3)) await finish();
  assert.equal(reloaded.view('claude').blocked, false);
});

test('provider queue notices stay on the board and send one alert per incident', t => {
  const start = 1_000_000, reset = start + 60 * 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const changes = new EventEmitter();
  const store = { changes } as ForemanStore;
  const alerts: string[] = [];
  changes.on('scheduler-notice', message => alerts.push(message));

  providerQueued(store, 'claude', reset);
  t.mock.timers.setTime(start + 180_000);
  providerQueued(store, 'claude', reset);
  assert.equal(alerts.length, 1);
  assert.deepEqual(providerQueueNotices(store), alerts);

  t.mock.timers.setTime(reset - 1);
  assert.deepEqual(providerQueueNotices(store), []);
  providerQueued(store, 'claude', reset);
  assert.equal(alerts.length, 1);

  t.mock.timers.setTime(reset);
  providerQueued(store, 'claude', reset + 900_000);
  assert.equal(alerts.length, 2);
});
