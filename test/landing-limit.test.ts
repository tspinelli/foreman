import assert from 'node:assert/strict';
import test from 'node:test';
import type { Project, Task } from '../src/core/types.ts';
import { landingLimitHolds } from '../src/worker/landing-limit.ts';

const task = (id: string, state: Task['state'], fields: Partial<Task> = {}) => ({
  id, project: 'trial', state, plan: 'Make the approved change.', ...fields,
} as Task);

test('the landing limit holds first builds by project until a slot opens', async () => {
  const build = task('build', 'queued');
  const fast = task('fast', 'inbox', { lane: 'fast' });
  const worker = { epoch: 'earlier-build', spent_ms: 0, tokens: 0 };
  const candidates = [
    build, fast, task('plan', 'inbox', { lane: 'full' }), task('replan', 'queued', { plan: '' }),
    task('research', 'queued', { outcome: 'research' }), task('report', 'queued', { outcome: 'decision' }),
    task('retry', 'queued', { started_at: '2026-12-11T10:00:00Z' }),
    task('fix', 'queued', { worker: { ...worker, result: { summary: 'Built.', how_to_test: '', learned: [], check_steps: [], watch_for: [] } } }),
    task('landing-fix', 'queued', { worker: { ...worker, landing_fix: { gate: 'tests', failure: 'Failed.', extra: '', base: 'base' } } }),
    task('other-build', 'queued', { project: 'other' }),
  ];
  const onTheWay = [task('checking', 'checking'), task('ready', 'ready'), task('landing', 'landing'), task('also-ready', 'ready')];
  let limit: number | undefined;
  const reads: string[] = [];
  const store = {
    async getProject(id: string) { reads.push(id); return { gates: { landing_limit: limit } } as Project; },
    async listTaskSummaries<T>(project: string | undefined, select: (record: Readonly<Task>) => T) {
      return (project === 'trial' ? [
        ...onTheWay, task('report-ready', 'ready', { kind: 'research' }), task('batch-ready', 'ready', { kind: 'batch' }),
        task('backlogged', 'ready', { backlog: true }),
        task('branch-test-copy', 'ready', { feature_work: { action: 'try', branch: 'develop', tip: 'tip' } }),
      ] : []).map(select);
    },
  };

  assert.equal((await landingLimitHolds(store, candidates)).size, 0);
  reads.length = 0;
  limit = 4;
  const line = 'Waiting: 4 tasks are built and not yet landed, and the limit is 4. On a Ready task, choose Accept and land or Ask for changes to free a slot.';
  assert.deepEqual(await landingLimitHolds(store, candidates), new Map([[build.id, line], [fast.id, line]]));
  assert.deepEqual(reads.sort(), ['other', 'trial']);
  onTheWay.pop();
  assert.equal((await landingLimitHolds(store, candidates)).size, 0);
  limit = 0;
  onTheWay.push(task('also-ready', 'ready'));
  assert.equal((await landingLimitHolds(store, candidates)).size, 0);
  limit = 1;
  onTheWay.splice(1);
  assert.equal((await landingLimitHolds(store, candidates)).get(build.id), 'Waiting: 1 task is built and not yet landed, and the limit is 1. On a Ready task, choose Accept and land or Ask for changes to free a slot.');
});
