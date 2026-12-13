import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';

test('a 250-task board fits the overview response time and size budgets', async t => {
  const { store, fetch, base, json } = await fixture(t, () => ({ workerEnabled: false }));
  for (let i = 0; i < 250; i++) {
    await store.createTask('ibird-react', { title: `Task ${i + 1}`, request: 'Task details. '.repeat(300) },
      task => ({ ...task, state: 'queued', plan: 'Make the requested change.' }));
  }
  const started = performance.now(), cpuStarted = process.cpuUsage();
  const response = await fetch(base + '/api/overview');
  assert.equal(response.status, 200);
  const payload = await response.text();
  const elapsed = performance.now() - started;
  const { user, system } = process.cpuUsage(cpuStarted);
  const cpuMs = (user + system) / 1000;
  assert.ok(cpuMs < 300, `250-task overview used ${cpuMs.toFixed(1)} ms of CPU time (budget: under 300 ms)`);
  assert.equal(JSON.parse(payload).running.length, 250);
  assert.ok(Buffer.byteLength(payload) <= 300_000);
  const { data } = await json('/api/health');
  const durationStatus = data.items.find((item: { id: string }) => item.id === 'overview-duration')?.status;
  assert.ok(durationStatus === 'pass' || elapsed >= 300 && durationStatus === 'warn');
  assert.equal(data.items.find((item: { id: string }) => item.id === 'overview-size')?.status, 'pass');
});
