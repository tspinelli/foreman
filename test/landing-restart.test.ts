import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { landingChecks } from '../src/worker/landing-checks.ts';
import { acquireBuildSlot, checkAdmission, runningChecks } from '../src/worker/build-queue.ts';
import type { Context } from '../src/worker/index.ts';

async function landing(t: test.TestContext) {
  const { store, repo, git } = await fixture(t);
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(repo, 'one.test.js'), '');
  git('add', '.'); git('commit', '-qm', 'Task');
  const project = { ...await store.getProject('trial'), gates: { tests: 'node --test {files}', tests_full_at_landing: true } };
  await store.writeProject(project);
  const task = { ...await store.createTask('trial', { title: 'Change', request: '' }), worktree: repo, base, landing: { checks_pending: true } };
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  let runs = 0;
  const host = {
    store, task: async () => task, prepareTaskCopy: async () => {}, event: async () => {}, gateSave: async () => {},
    shell: async () => assert.fail(), baselineProblems: async () => assert.fail(), confirmProblems: async () => assert.fail(),
    runCheck: async () => { runs++; return { exit: 0, output: '', busy: false, detail: '', load_related: undefined }; },
  } satisfies Parameters<typeof landingChecks>[0];
  const run = (fetched = base, overrides: Partial<Parameters<typeof landingChecks>[0]> = {}) =>
    landingChecks({ ...host, ...overrides }, ctx, project, repo, 'main', 'landing-check', [], { fetched });
  return { git, store, run, runs: () => runs };
}

test('a resumed full landing suite requires the same base and task commit even with identical trees', async t => {
  const { git, run, runs } = await landing(t);
  await run();
  await run();
  assert.equal(runs(), 1);
  const moved = git('rev-parse', 'HEAD');
  await run(moved);
  assert.equal(runs(), 2);
  git('commit', '--allow-empty', '-qm', 'New task commit');
  await run(moved);
  assert.equal(runs(), 3);
});

test('restart waits through the landing comparison, failed test rerun and saved result', async t => {
  const { store, run, runs } = await landing(t);
  const scope = store.root, steps: string[] = [];
  t.after(() => { checkAdmission.delete(scope); });
  const slot = () => acquireBuildSlot('trial', AbortSignal.timeout(5000), undefined, {
    shadow: { store, project: 'trial', kind: 'test' }, checkScope: scope, landingTests: true, kind: 'landing-check',
  });
  let token: string;
  const next = async (step: string) => {
    assert.equal(runningChecks(scope)[0]?.token, token);
    const release = await slot();
    await release();
    steps.push(step);
  };
  await run(undefined, {
    runCheck: async () => {
      const release = await slot();
      token = release.token;
      checkAdmission.set(scope, () => true);
      await release();
      return { exit: 1, output: 'FAIL one.test.js', busy: false, detail: '', load_related: undefined };
    },
    baselineProblems: async () => { await next('base'); return { problems: [] }; },
    confirmProblems: async () => { await next('rerun'); return { confirmed: [], flaky: [] }; },
    event: async (_, type) => {
      if (type === 'check-passed') {
        assert.equal(runningChecks(scope)[0]?.token, token);
        steps.push('saved');
      }
    },
  });
  assert.deepEqual(steps, ['base', 'rerun', 'saved']);
  assert.deepEqual(runningChecks(scope), []);
  checkAdmission.delete(scope);
  await run();
  assert.equal(runs(), 0);
});

test('a resumed landing reuses a successful whole-suite retry only after a complete run', async t => {
  const { run, runs } = await landing(t);
  let attempts = 0;
  const retry = () => run(undefined, {
    runCheck: async () => ({
      exit: 0, output: '', busy: false, detail: '', incomplete: ++attempts === 1,
      load_related: { retried: true, passed: true },
    }),
  });
  await retry();
  await retry();
  assert.equal(attempts, 2);
  await run();
  assert.equal(runs(), 0);
});
