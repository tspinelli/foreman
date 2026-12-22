// @related-folder src/core/
// @related-folder src/worker/
// @related-folder src/server/
// @related-folder src/integrations/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attemptStart, busyStop, movedLandingStop, nextTry, operatorHiccup, restartStop, taskStop } from '../src/core/task-stop.ts';
import { transition } from '../src/core/transitions.ts';
import { ForemanError, ownerActions, type CodeResult, type Task, type TaskEvent } from '../src/core/types.ts';
import { fixture } from './context-fixture.ts';

test('only the transition table directly sets the stuck state, and stuck is not an owner action', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  // The event-kind lookup and the two retry preconditions do not write task state.
  const nonWrites = new Map([
    ['src/core/owner-asks.ts', "const legacyKinds: Record<string, AskKind> = { stuck: 'stuck',"],
    ['src/server/app.ts', "store.transition(match[1], 'retry', undefined, { state: 'stuck', beforeSave:"],
    ['src/server/operator.ts', "this.store.transition(id, 'retry', undefined, { state: 'stuck', event: stamp }"],
  ]);
  const directStop = /\bstate\s*=\s*(['"`])stuck\1|(?:\b(?:state|stuck)\b|'(?:state|stuck)'|"(?:state|stuck)")\s*:\s*(['"`])stuck\2/g;
  const violations: string[] = [];
  for (const area of ['core', 'worker', 'server', 'integrations']) {
    const entries = await readdir(join(root, 'src', area), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      const path = join(entry.parentPath, entry.name);
      const file = relative(root, path);
      if (file === 'src/core/transitions.ts') continue;
      const source = await readFile(path, 'utf8');
      const nonWrite = nonWrites.get(file);
      const checked = nonWrite ? source.replace(nonWrite, ' '.repeat(nonWrite.length)) : source;
      for (const match of checked.matchAll(directStop)) {
        const line = source.slice(0, match.index).split('\n').length;
        violations.push(`${file}:${line}`);
      }
    }
  }
  assert.deepEqual(violations.sort(), [], 'Use store.transition to stop a task.');
  assert.ok(!(ownerActions as readonly string[]).includes('stuck'), 'Stuck is reserved for internal transitions.');
});

test('the stop sorter renews the allowance only when the owner chooses Try again', async t => {
  const { store } = await fixture(t);
  const { id } = await store.createTask('trial', { title: 'Interrupted task', request: '' });
  const epoch = 'interrupted-run';
  await store.updateTask(id, task => ({ ...task, state: 'running', worker: { epoch, spent_ms: 0, tokens: 0 } }));

  assert.ok((await store.transition(id, 'stuck', restartStop, { epoch })).ok);
  assert.equal((await store.getTask(id)).state, 'running');
  const retried = (await store.readEvents(id)).at(-1);
  assert.equal(retried?.type, 'hiccup-retried');
  assert.equal(retried?.data.hiccup, 'restart');
  for (const { text, data } of [
    { text: 'Queued the task for another try.', data: { action: 'retry', auto: true } },
    { text: 'Added more time and tokens and queued another try.', data: { action: 'more-budget' } },
  ]) {
    await store.appendEvent(id, { t: new Date().toISOString(), type: 'retried', text, data });
  }

  assert.ok((await store.transition(id, 'stuck', restartStop, { epoch })).ok);
  const stopped = await store.getTask(id);
  assert.equal(stopped.state, 'stuck');
  assert.match(stopped.needs_you_reason, /This happened again/);

  assert.ok((await store.transition(id, 'retry')).ok);
  await store.updateTask(id, task => ({ ...task, state: 'running', worker: { epoch, spent_ms: 0, tokens: 0 } }));
  assert.ok((await store.transition(id, 'stuck', restartStop, { epoch })).ok);
  assert.equal((await store.getTask(id)).state, 'running');
  assert.equal((await store.readEvents(id)).at(-1)?.type, 'hiccup-retried');
});

test('known provider stops wait without spending attempts and ordinary failures stop immediately', () => {
  const task = { agent: 'codex', state: 'running', worker: { epoch: 'run', spent_ms: 10, tokens: 5 }, budget: { minutes: 10, tokens: 100 } } as Task;
  const now = '2026-12-03T21:01:00.000Z';
  const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  const capacity = ['Selected model is at capacity. Please try a different model.', 'API Error: 529: overloaded', 'API Error: Repeated 529', 'API Error: Overloaded'];
  const network = ['stream disconnected before completion', 'Connection failed: error sending request', 'error sending request',
    'Reconnecting... waiting for network (Connection failed: error sending request)', 'API Error: Connection error', 'Unable to connect to API', 'Request timed out'];
  for (const [messages, kind, label] of [
    [capacity, 'agent-capacity', 'The model is at capacity'], [network, 'agent-network', 'The agent lost its network connection'],
  ] as const) for (const message of messages) {
    const history: TaskEvent[] = [];
    const reason = `Couldn't finish the task: ${message}`;
    const stop = transition(task, 'stuck', reason);
    assert.ok(stop.ok);
    stop.event.t = now;
    for (const minutes of [1, 3, 10]) {
      const result = taskStop(task, stop, history);
      const until = Date.parse(now) + minutes * 60_000;
      const text = `${label}; trying again at ${clock.format(until).toLowerCase()}.`;
      assert.deepEqual(result.task.worker, { ...task.worker, pause: { agent: 'codex', kind: 'limit', since: Date.parse(now), until, retry: true, reason: text } });
      assert.equal(result.task.state, 'running');
      assert.equal(result.task.needs_you, false);
      assert.equal(result.task.escalation, undefined);
      assert.deepEqual(result.task.budget, task.budget);
      assert.equal(result.event.type, 'hiccup-retried');
      assert.equal(result.event.data.hiccup, kind);
      assert.equal(result.event.text, text);
      history.push(result.event);
    }
    if (kind === 'agent-capacity') {
      const result = taskStop(task, stop, history);
      assert.deepEqual(result.task.worker, { ...task.worker, capacity_fallback: true });
      assert.equal(result.task.state, 'running');
      assert.equal(result.event.type, 'hiccup-retried');
      history.push(result.event);
    }
    assert.equal(attemptStart(history), 0);
    const exhausted = taskStop(task, stop, history);
    assert.equal(exhausted.task.state, 'stuck');
    assert.match(exhausted.task.needs_you_reason, kind === 'agent-capacity' ? /tried the other provider.*Choose Try again later/ : /still failed after retries at 1, 3 and 10 minutes.*choose Try again/);
    const landing = { ...task, state: 'landing' } as const;
    const landingStop = transition(landing, 'stuck', reason);
    assert.ok(landingStop.ok);
    assert.equal(taskStop(landing, landingStop, []), landingStop);
  }
  for (const message of ['The agent did not return strict JSON.', 'The check reported that the queue is at capacity.', 'API Error: 5290']) {
    const stop = transition(task, 'stuck', `Couldn't finish the task: ${message}`);
    assert.ok(stop.ok);
    assert.equal(taskStop(task, stop, []), stop);
  }
});

for (const [kind, message] of [
  ['agent-capacity', 'Selected model is at capacity'], ['agent-network', 'Request timed out'],
]) test(`${kind} starts a fresh retry schedule after progress`, () => {
  const task = { agent: 'codex', state: 'running', worker: { epoch: 'run', spent_ms: 0, tokens: 0 }, budget: { minutes: 10, tokens: 100 } } as Task;
  const stop = transition(task, 'stuck', `Couldn't finish the task: ${message}`);
  assert.ok(stop.ok);
  const { t } = stop.event;
  const history: TaskEvent[] = [];
  const expectDelay = (minutes: number) => {
    const result = taskStop(task, stop, history);
    assert.equal(result.task.worker?.pause?.until, Date.parse(t) + minutes * 60_000);
    history.push(result.event);
  };
  for (const type of ['gate-finished', 'review-independence', 'plan-critic']) {
    expectDelay(1);
    history.push({ t, type, text: '', data: {} });
  }
  expectDelay(1);
  history.push({ t, type: 'running', text: '', data: { from: 'checking', to: 'running' } });
  expectDelay(1);
  history.push({ t, type: 'check-passed', text: '', data: {} });
  expectDelay(3);
  history.push({ t, type: 'check-failed', text: '', data: {} });
  expectDelay(10);
});

test('each hiccup uses its declared retry steps and then gives up', () => {
  const task = { state: 'checking', worker: { epoch: 'run', spent_ms: 0, tokens: 0 }, budget: { minutes: 10, tokens: 100 } } as Task;
  const single = /This happened again after Foreman tried once on its own\. Earlier:/;
  const network = "Couldn't merge: Could not resolve host: example.com";
  const stopRows = [
    { reason: 'Ran out of its time budget', kind: 'time-budget', tries: [/Gave the task 45 more minutes and tried again\.$/], exhausted: single, budget: { minutes: 55, tokens: 100 } },
    { reason: 'Ran out of its token budget.', kind: 'token-budget', tries: [/Gave the task two million more tokens and tried again\.$/], exhausted: single, budget: { minutes: 10, tokens: 2_000_100 } },
    { reason: restartStop, kind: 'restart', tries: [/Picked up the interrupted task again\.$/], exhausted: single },
    { reason: busyStop, kind: 'busy', tries: [/Put the check back in line to try again\.$/], exhausted: single },
    { reason: movedLandingStop, kind: 'push-moved', landing: true, tries: [/Tried again on the latest work\.$/], exhausted: single },
    { reason: network, kind: 'network', landing: true, tries: [/about 30 seconds\.$/, /about 3 minutes\.$/], exhausted: /The network still did not respond after two retries/, data: { landing_network: 'exhausted' } },
    { reason: network, kind: 'network', tries: [/Tried again after a temporary connection failure\.$/], exhausted: single },
  ] as const;
  for (const row of stopRows) {
    const landing = 'landing' in row && row.landing;
    let current: Task = { ...task, ...(landing && { state: 'landing', landing: { checks_pending: false } }) };
    const history: TaskEvent[] = [];
    if (row.kind === 'network') history.push({ t: new Date().toISOString(), type: 'hiccup-retried', text: '', data: { auto: true, hiccup: 'network', landing_network: !landing } });
    for (const [i, line] of row.tries.entries()) {
      const stop = transition(current, 'stuck', row.reason);
      assert.ok(stop.ok);
      const result = taskStop(current, stop, history);
      assert.equal(result.event.type, row.kind === 'push-moved' ? 'landing-retry' : 'hiccup-retried');
      assert.equal(result.event.data.hiccup, row.kind);
      assert.match(result.event.text, line);
      assert.equal(result.task.state, current.state);
      assert.equal(result.task.needs_you, false);
      assert.deepEqual(result.task.budget, 'budget' in row ? row.budget : task.budget);
      if (landing && row.kind === 'network') {
        assert.deepEqual(result.task.worker?.landing_network_retry, { attempts: i + 1, at: Date.parse(stop.event.t) + [30_000, 180_000][i] });
        assert.equal(result.event.data.landing_network, true);
      }
      history.push(result.event);
      // Replacing the worker does not renew the allowance.
      current = { ...result.task, worker: { ...task.worker! } };
    }
    const stop = transition(current, 'stuck', row.reason);
    assert.ok(stop.ok);
    const result = taskStop(current, stop, history);
    assert.equal(result.event.type, 'stuck');
    assert.equal(result.task.needs_you_reason, result.event.text);
    assert.match(result.event.text, row.exhausted);
    assert.deepEqual(result.event.data, { ...stop.event.data, ...('data' in row ? row.data : {}) });
  }

  const operatorRows = [
    ["Couldn't get the project ready: Setup exited early", 'project-setup', 'preparation', 'repair', 'retry preparation'],
    ["Foreman's check failed at Build: Dependencies missing", 'foreman-check', 'check', 'repair', undefined],
    ["The check itself couldn't run: Tool missing", 'check-unavailable', undefined, 'retry', 'retry checks'],
    ['Tests still fails after two fix attempts: test failed. Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.', 'unrelated-failures', undefined, 'retry', 'retry checks'],
  ] as const;
  const withResult: Task = { ...task, worker: { ...task.worker!, result: { summary: '', how_to_test: '', check_steps: [], watch_for: [], learned: [] } } };
  for (const [reason, kind, source, remedy, action] of operatorRows) {
    const row = operatorHiccup(reason);
    assert.ok(row);
    assert.equal(row.kind, kind);
    assert.equal(row.when(withResult, source ? { source } : undefined), true);
    assert.equal(row.when(task, { source: 'none' }), false);
    assert.equal(row.remedy, remedy);
    const stop = transition(task, 'stuck', reason);
    assert.ok(stop.ok);
    const { step } = nextTry(row, [stop.event]);
    assert.ok(step);
    assert.equal(step.action, action);
    const repair = { t: stop.event.t, type: 'operator-repair', text: step.text(action ?? 'Build again', row.label), data: { auto: true } };
    assert.match(repair.text, /^Foreman repaired this itself:/);
    for (const event of [repair, { ...repair, data: { ...repair.data, hiccup: kind } }]) {
      const used: ReturnType<typeof nextTry> = nextTry(row, [stop.event, event]);
      assert.equal(used.step, undefined);
      assert.equal(used.n, 1);
      assert.match(row.gaveUp(reason, used.n, used.earlier!), /^The same problem came back\./);
    }
  }
});

test('createTask refuses to save a task prepared in the stuck state', async t => {
  const { store } = await fixture(t);
  const state: Task['state'] = 'stuck';

  await assert.rejects(store.createTask('trial', { title: 'Direct stop', request: '' }, task => ({ ...task, state })), {
    name: ForemanError.name,
    message: 'A task can only be stopped through the stop sorter.',
  });
  assert.deepEqual(await store.listTasks(), []);
});

test('updateTask refuses to save a newly stuck state', async t => {
  const { store } = await fixture(t);
  const { id } = await store.createTask('trial', { title: 'Direct stop', request: '' });
  const path = await store.taskFile(id);
  const before = await readFile(path, 'utf8');
  const state: Task['state'] = 'stuck';

  await assert.rejects(store.updateTask(id, task => ({ ...task, state })), {
    name: ForemanError.name,
    message: 'A task can only be stopped through the stop sorter.',
  });
  assert.equal(await readFile(path, 'utf8'), before);
});

test('Try again after a long busy wait reruns only the check on the finished work', () => {
  const result: CodeResult = { summary: 'Done.', how_to_test: '', check_steps: [], watch_for: [], learned: [] };
  const task = { state: 'stuck', needs_you_reason: 'The Mac stayed busy for 60 minutes (load 65.3 on 10 cores). The tests did not start. Choose Try again when the Mac is quieter.',
    worker: { epoch: 'run', spent_ms: 10, tokens: 5, result }, budget: { minutes: 10, tokens: 100 } } as Task;
  const retried = transition(task, 'retry');
  assert.ok(retried.ok);
  assert.equal(retried.task.state, 'queued');
  assert.deepEqual(retried.task.worker?.result, result);
  assert.notEqual(retried.task.worker?.epoch, 'run');
  assert.equal(retried.task.worker?.spent_ms, 0);
  assert.equal(retried.task.worker?.tokens, 0);
});
