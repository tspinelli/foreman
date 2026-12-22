import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import type { Task, TaskEvent } from '../src/core/index.ts';
import type { Context } from '../src/worker/index.ts';
import { batteryNotice, onPowerChange, powerTick, sleptDuring, sleptToday } from '../src/worker/power-watch.ts';
import { budgetReason, checkpointTestsTime, timeChat, timeProcess } from '../src/worker/task-budget.ts';

let wall = new Date(2026, 0, 1, 8).getTime(), mono = 0;
function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => mono);
  const advance = (elapsed: number, counted = elapsed) => { wall += elapsed; mono += counted; };
  const events: { task: string; event: TaskEvent }[] = [], messages: string[] = [];
  const store = { changes: new EventEmitter(), appendEvent: async (task: string, event: TaskEvent) => { events.push({ task, event }); } };
  let onBattery = false;
  const tick = (running = false, activeTasks: string[] = []) => powerTick(store, { running, activeTasks }, {
    read: async () => onBattery, send: async text => { messages.push(text); },
  });
  return { advance, events, messages, store, tick, battery: (value: boolean) => { onBattery = value; } };
}

test('agent, check, Tests gate and chat budgets exclude sleep counted by the monotonic clock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { advance, tick } = fixture(t);
  await tick();
  const turn = new AbortController();
  const chat = timeChat(turn, 1);
  const primeChat = chat();
  advance(58_000);
  t.mock.timers.tick(58_000);
  primeChat();
  await tick();

  const task = { state: 'running', budget: { minutes: 1, tokens: 100 }, tests_budget_minutes: 1 } as Task;
  const context = (): Context => ({
    id: 'task', epoch: 'current', controller: new AbortController(), spent: 58_000, testsSpent: 58_000,
    tokens: 0, lastSave: 0, promise: Promise.resolve(),
  });
  const agent = context(), check = context(), tests = context();
  const stopAgent = timeProcess(agent, task)();
  const stopCheck = timeProcess(check, task, () => false)();
  const stopTests = timeProcess(tests, task, undefined, true)();
  const stopChat = chat();

  advance(2 * 3_600_000 + 1000);
  t.mock.timers.tick(2000);
  assert.equal(turn.signal.aborted, false);
  for (const ctx of [agent, check, tests]) assert.equal(budgetReason(ctx, task), undefined);
  assert.equal(checkpointTestsTime(tests), 59_000);
  stopAgent();
  stopCheck();
  stopTests();
  assert.equal(agent.spent, 59_000);
  assert.equal(check.spent, 59_000);
  assert.equal(tests.testsSpent, 59_000);
  for (const ctx of [agent, check, tests]) assert.equal(ctx.controller.signal.aborted, false);

  stopChat();
  chat();
  advance(999);
  t.mock.timers.tick(999);
  assert.equal(turn.signal.aborted, false);
  advance(1);
  t.mock.timers.tick(1);
  assert.match(turn.signal.reason.message, /ran out of its time budget/);
  await tick();
});

test('one sleep event reaches each task active across the gap even if the monotonic clock paused', async t => {
  const { advance, tick, events } = fixture(t);
  await tick(true, ['a', 'b', 'finished']);
  const from = wall, started = mono, alreadySlept = sleptToday(wall);
  advance(30 * 60_000, 1000);
  assert.equal(sleptDuring(started, mono), 0);
  const active = ['a', 'b', 'b', 'new'];
  await tick(true, active);
  advance(1000);
  await tick(true, active);
  assert.deepEqual(events.map(({ task }) => task), ['a', 'b']);
  for (const { event } of events) {
    assert.equal(event.type, 'slept');
    assert.match(event.text, /^The Mac slept from .+ to .+\.$/);
    assert.deepEqual(event.data, { from, to: from + 30 * 60_000 });
  }
  assert.equal(sleptToday(wall), alreadySlept + 30 * 60_000);
});

test('the battery notice clears when idle or on AC and Telegram sends once per unplug', async t => {
  const { advance, tick, battery, messages, store } = fixture(t);
  const visible: boolean[] = [];
  t.after(onPowerChange(store, () => visible.push(Boolean(batteryNotice(store)))));
  battery(true);
  await tick(true);
  assert.equal(batteryNotice(store)?.text, 'On battery: closing the lid will pause running work');
  advance(10_000);
  await tick(true);
  await tick();
  assert.equal(batteryNotice(store), undefined);
  await tick(true);
  assert.equal(messages.length, 1);

  battery(false);
  advance(60_000);
  await tick();
  battery(true);
  advance(60_000);
  await tick();
  assert.equal(batteryNotice(store), undefined);
  assert.equal(messages.length, 1);
  await tick(true);
  advance(10_000);
  await tick(true);
  assert.deepEqual(messages, Array(2).fill('On battery: closing the lid will pause running work.'));

  battery(false);
  advance(10_000);
  await tick(true);
  assert.equal(batteryNotice(store), undefined);
  assert.deepEqual(visible, [true, false, true, false, true, false]);
});

test('a timeout across sleep waits for the network and retries only once', async t => {
  const { resumeAfterSleep } = await import('../src/worker/sleep-retry.ts');
  const { advance, tick } = fixture(t);
  await tick();
  const task = async () => ({ state: 'planning', agent: 'codex' }) as Task;
  const signal = new AbortController().signal;
  const log: boolean[] = [];
  let runs = 0, probes = 0;
  const timeout = new Error('workspace routing discovery timed out');
  await assert.rejects(resumeAfterSleep(async () => {
    runs++;
    advance(125_000, 1000);
    throw timeout;
  }, task, () => signal, async waiting => { log.push(waiting); },
  async () => ++probes === 2, async () => {}), error => error === timeout);
  assert.equal(runs, 2);
  assert.equal(probes, 2);
  assert.deepEqual(log, [true, false]);
});

test('a timeout without a sleep gap still reaches stuck handling', async t => {
  const { resumeAfterSleep } = await import('../src/worker/sleep-retry.ts');
  const { advance, tick } = fixture(t);
  await tick();
  const timeout = new Error('Git fetch failed: TimeoutError');
  const signal = new AbortController().signal;
  let runs = 0;
  await assert.rejects(resumeAfterSleep(async () => {
    runs++;
    advance(20_000);
    throw timeout;
  }, async () => assert.fail('should not prepare a retry'), () => signal,
  async () => assert.fail('should not report a retry')), error => error === timeout);
  assert.equal(runs, 1);
});
