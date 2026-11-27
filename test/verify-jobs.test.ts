import assert from 'node:assert/strict';
import test from 'node:test';
import type { Context } from '../src/worker/index.ts';
import { Paused, verifyJobs } from '../src/worker/verify-jobs.ts';

test('scenario: Verify overlaps its jobs and stops siblings before diagnosing a failed check', async () => {
  const ctx = { controller: new AbortController() } as Context;
  const jobs = ['type check', 'tests', 'build', 'review'];
  const started: string[] = [], stopped: string[] = [];
  const allStarted = Promise.withResolvers<void>();
  const results = await verifyJobs(ctx, jobs.map(name => async (job, fail) => {
    started.push(name);
    if (started.length === jobs.length) allStarted.resolve();
    if (name !== 'tests') {
      await new Promise<void>(resolve => job.controller.signal.addEventListener('abort', () => resolve(), { once: true }));
      stopped.push(name);
      job.controller.signal.throwIfAborted();
    }
    await allStarted.promise;
    await fail();
    assert.deepEqual(stopped.sort(), ['build', 'review', 'type check']);
    return 'tests failed';
  }), Boolean);
  assert.deepEqual(started, jobs);
  assert.deepEqual(results.filter(result => 'cancelled' in result).map(result => result.index), [0, 2, 3]);
  assert.deepEqual(results.at(-1), { index: 1, value: 'tests failed' });
  assert.equal(ctx.controller.signal.aborted, false);
});

test('scenario: a paused review lets sibling checks finish and puts their results first', async () => {
  const ctx = { controller: new AbortController() } as Context;
  const pause = new Paused();
  const results = await verifyJobs(ctx, [
    async () => { throw pause; },
    async job => {
      await new Promise<void>(resolve => setImmediate(resolve));
      job.controller.signal.throwIfAborted();
      return 'tests passed';
    },
  ], () => false);
  assert.deepEqual(results, [{ index: 1, value: 'tests passed' }, { index: 0, error: pause }]);
});
