import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { gateCommand, requiredGates } from '../src/worker/config.ts';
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
  const upstream = (fetched?: string) =>
    landingChecks(host, ctx, project, repo, 'main', 'landing-check', undefined, { testBase: base, fetched });
  return { git, store, run, upstream, project, task, runs: () => runs };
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

test('project checks skip only known non-matches during work and run even on an unchanged landing base', async t => {
  const { project, run, store, task } = await landing(t);
  const command = ' npm run browser ';
  project.checks = [command];
  project.check_files = [{ command: command.trim(), files: ['client/', '*.css'] }];
  const gate = { key: 'check-0' } as Parameters<typeof gateCommand>[1];
  const working = (files: string[]) => gateCommand(project, gate, files, true);
  const skipped = working(['server/app.ts']);
  assert.equal(skipped.command, undefined);
  assert.match(skipped.reason!, /Skipped npm run browser because no changed file matched client.*will run before landing/);
  for (const files of [['client/app.ts'], ['theme/app.css'], [], ['bad\uFFFDpath']]) assert.equal(working(files).command, command);
  task.lane = 'fast';
  assert.ok((await run()).some(check => check.command === command));
  await store.writeProject(project);
  const gates = { ...project.gates, tests_full: '  npm run browser ' };
  assert.deepEqual((await store.saveProject({ gates }, project.id)).check_files, []);
  const stale = { ...project, gates };
  assert.equal(gateCommand(stale, gate, ['server/app.ts'], true).command, command);
  assert.ok(!requiredGates(stale, task, [], true).some(g => g.key === gate.key));
  assert.ok(!requiredGates(stale, { ...task, lane: undefined }, []).some(g => g.key === gate.key));
  project.check_files[0].files = [];
  assert.equal(working(['server/app.ts']).command, command);
  task.gates = [{ ...gate, deferred_command: command }];
  project.checks = [command.trim()];
  assert.ok((await run()).some(check => check.command === command.trim()));
});

test('an unreadable landing diff runs the filtered command and still blocks completion', async t => {
  const { project, run, runs, task } = await landing(t);
  project.checks = ['browser'];
  project.check_files = [{ command: 'browser', files: ['client/'] }];
  task.base = 'missing-revision';
  await assert.rejects(run(), /missing-revision/);
  assert.equal(runs(), 1);
});

test('landing falls back to task files only when the upstream list is missing', async t => {
  const { project, task, upstream } = await landing(t);
  Object.assign(project.gates, { lint: 'lint {files}' });
  project.checks = ['browser'];
  project.check_files = [{ command: 'browser', files: ['client/'] }];
  assert.equal((await upstream()).find(check => check.gate === 'lint')?.command, "lint 'one.test.js'");
  const unchanged = await upstream(task.base);
  assert.ok(!unchanged.some(check => check.gate === 'lint'));
  assert.ok(unchanged.some(check => check.command === 'browser'));
});

test('an unreadable upstream diff runs the filtered check but cannot complete landing', async t => {
  const { project, upstream, runs } = await landing(t);
  project.checks = ['browser'];
  project.check_files = [{ command: 'browser', files: ['client/'] }];
  await assert.rejects(upstream('missing-upstream'), /missing-upstream/);
  assert.equal(runs(), 1);
});
