import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { declaredNeeds, jobNeeds, machineCosts, recordJobCost, trackJob, tryJob } from '../src/worker/job-needs.ts';
import { fixture } from './server-fixture.ts';

test('each scheduler job has declared costs and at most one exclusive resource', () => {
  const project = 'field-guide';
  const cases = [
    ['plan', 0.5, 1, 4], ['code', 0.5, 1, 3], ['review', 0.5, 1, 2], ['chat', 0.5, 1, 3],
    ['prepare', 0.5, 0.5, 3], ['install', 2, 2, 3, 'package-cache:field-guide'],
    ['test', 6, 3, 2], ['typecheck', 2, 2, 2], ['build', 8, 10, 2, 'build-folder:field-guide'],
    ['try', 2, 3, 0, 'simulator:sim-1'], ['release', 8, 10, 0, 'release-and-signing:field-guide'],
    ['merge', 0.5, 0.5, 1, 'branch:main'], ['push', 0.5, 0.5, 1, 'branch:main'],
    ['background', 0.5, 1, 5],
  ] as const;
  for (const [kind, cores, memory, rank, exclusive] of cases) {
    const resource = kind === 'try' ? 'sim-1' : kind === 'merge' || kind === 'push' ? 'main' : undefined;
    assert.deepEqual(declaredNeeds({ kind, project, parallelFiles: 12, resource }),
      { cores, memory, rank, ...(exclusive ? { exclusive } : {}) });
  }
  assert.equal(declaredNeeds({ kind: 'test', project, parallelFiles: 3 }).cores, 3);
  const store = { root: '', path: async () => '' };
  assert.deepEqual([tryJob(store, project, { mode: 'full', target: 'Web' }, true), tryJob(store, project, { mode: 'fast', target: 'iPad' }, true)].map(job => [job.kind, declaredNeeds(job).exclusive]),
    [['build', 'build-folder:field-guide'], ['try', 'simulator:iPad']]);
  assert.deepEqual(declaredNeeds({ kind: 'merge', project, resource: 'feature-try-copy', rank: 0 }),
    { cores: 0.5, memory: 0.5, exclusive: 'branch:feature-try-copy', rank: 0 });
});

test('the costs endpoint and job needs switch to measured costs at five samples', async t => {
  const { store, json } = await fixture(t);
  const job = { store, project: 'ibird-react', kind: 'code' } as const;
  const prior = { cores: 0.5, memory: 1, rank: 3 };
  const sample = { cpuSeconds: 12, elapsedSeconds: 4, peakMemoryBytes: 4 * 1024 ** 3 };
  await Promise.all(Array.from({ length: 4 }, () => recordJobCost(job, sample)));
  assert.deepEqual(await jobNeeds(job), prior);
  const getRow = async () => {
    const response = await json('/api/machine/costs');
    assert.equal(response.status, 200);
    return response.data.costs.find((row: { project: string; kind: string }) => row.project === job.project && row.kind === job.kind);
  };
  assert.deepEqual(await getRow(), { project: job.project, kind: job.kind, declared: prior, measured: null, usualSeconds: 4, samples: 4 });

  await recordJobCost(job, sample);
  assert.deepEqual(await jobNeeds(job, { cores: 2, memory: 3 }), { cores: 2, memory: 3, rank: 3 });
  assert.deepEqual(await jobNeeds({ ...job, kind: 'plan' }), declaredNeeds({ ...job, kind: 'plan' }));
  assert.deepEqual(await jobNeeds({ ...job, project: 'other' }), prior);
  const row = await getRow();
  assert.equal(row.samples, 5);
  assert.ok(row.measured.cores > 0 && row.measured.cores <= 3);
  assert.ok(row.measured.memory > 0 && row.measured.memory <= 4);

  await Promise.all(Array.from({ length: 20 }, () => recordJobCost(job, { ...sample, cpuSeconds: 0, peakMemoryBytes: 1 })));
  assert.deepEqual(await jobNeeds(job, { cores: 2, memory: 3 }), { cores: 0.1, memory: 0.125, rank: 3 });
  assert.equal((await getRow()).samples, 20);
});

test('tracked command completion waits for the cost sample to be saved', async t => {
  const { store } = await fixture(t);
  const probe = t.mock.method(childProcess, 'execFile', (_file: string, _args: string[], _options: unknown, callback: (error: null, output: string) => void) => {
    queueMicrotask(() => callback(null, '123 1 123 0:00.01 1024\n'));
    return { pid: 456 };
  });
  syncBuiltinESMExports();
  try {
    const child = Object.assign(new EventEmitter(), { pid: 123 }) as ChildProcess;
    const measured = trackJob(child, { store, project: 'ibird-react', kind: 'try' });
    child.emit('close', 0);
    await measured;
    const { costs } = await machineCosts(store);
    assert.equal(costs.find(row => row.project === 'ibird-react' && row.kind === 'try')?.samples, 1);
  } finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
});
