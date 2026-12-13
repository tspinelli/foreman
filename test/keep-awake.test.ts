import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { setKeepAwakeSpawner, wantAwake } from '../src/worker/keep-awake.ts';
import { watchAdmission } from '../src/worker/machine-jobs.ts';

function fakeCaffeinate(t: TestContext) {
  const calls: unknown[] = [];
  const children: ChildProcess[] = [];
  let stops = 0;
  setKeepAwakeSpawner(((command, args, options) => {
    calls.push([command, args, options]);
    const child = new ChildProcess();
    child.kill = () => { stops++; return true; };
    children.push(child);
    return child;
  }) as typeof import('node:child_process').spawn);
  t.after(() => {
    setKeepAwakeSpawner();
    wantAwake('jobs', false);
    wantAwake('live', false);
    for (const child of children) child.emit('exit', 0);
  });
  return { calls, children, get stops() { return stops; } };
}

test('keep awake holds one pid-bound assertion and retries after an unexpected exit', t => {
  const fake = fakeCaffeinate(t);
  wantAwake('jobs', true);
  wantAwake('jobs', true);
  wantAwake('live', true);
  assert.deepEqual(fake.calls, [['/usr/bin/caffeinate', ['-i', '-m', '-s', '-w', String(process.pid)], { stdio: 'ignore' }]]);
  wantAwake('jobs', false);
  assert.equal(fake.stops, 0);
  fake.children[0].emit('exit', 1);
  assert.equal(fake.calls.length, 1);
  wantAwake('live', true);
  assert.equal(fake.calls.length, 2);
  wantAwake('live', false);
  wantAwake('live', false);
  assert.equal(fake.stops, 1);
});

test('admitted jobs share the assertion and waiting jobs do not hold it', t => {
  const fake = fakeCaffeinate(t);
  const store = {};
  const a = watchAdmission(store, 'A', null, 'check', () => {});
  const b = watchAdmission(store, 'B', null, 'check', () => {});
  b('wait', '');
  assert.equal(fake.calls.length, 0);
  a('start', '');
  b('start', '');
  a('finish', '');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.stops, 0);
  b('finish', '');
  assert.equal(fake.stops, 1);
});
