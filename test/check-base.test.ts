import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import type { Task } from '../src/core/types.ts';
import { latestTaskBase } from '../src/worker/check-base.ts';
import { ensureWorktree } from '../src/worker/git.ts';
import { preparationErrorLine } from '../src/worker/preparation.ts';
import { fixture } from './context-fixture.ts';

test('preparation identifies worktree listing and base fetch failures', async t => {
  const { root, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const task = { id: 'trial-0001', worktree: join(root, 'trial-0001'), branch: 'foreman/trial-0001' } as Task;
  git('worktree', 'add', '-qb', task.branch!, task.worktree!);
  const signal = AbortSignal.timeout(20000);
  const shows = (pattern: RegExp) => (error: unknown) => {
    assert.match(preparationErrorLine(error), pattern);
    return true;
  };
  await assert.rejects(ensureWorktree({ ...project, repo: root }, task, signal), shows(/^Git worktree list failed: fatal: .*not a git repository/i));
  git('remote', 'add', 'origin', join(root, 'missing-remote'));
  await assert.rejects(latestTaskBase(project, task, signal), shows(/^Git fetch failed: fatal: .*missing-remote/i));
});

test('a local base cannot move onto unrecorded work in the task copy', async t => {
  const { root, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const worktree = join(root, 'trial-0001');
  const base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-qb', 'foreman/trial-0001', worktree);
  git('-C', worktree, 'commit', '--allow-empty', '-qm', 'Task edit');
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const signal = AbortSignal.timeout(20000);
  const task = { id: 'trial-0001', project: project.id, base, worktree } as Task;
  assert.deepEqual(await latestTaskBase(project, task, signal, worktree), { name: 'main', commit: base });

  git('checkout', '--detach', '-q');
  git('branch', '-f', 'main', head);
  await assert.rejects(latestTaskBase(project, task, signal, worktree), (error: Error) => {
    assert.match(error.message, /The local base branch main now points at this task's own work\./);
    assert.match(error.message, /Try again/);
    assert.equal(stuckReason(`Couldn't finish the task: ${error.message}`).key, 'base-self');
    return true;
  });
  assert.deepEqual(await latestTaskBase(project, { ...task, merged_base: head }, signal, worktree), { name: 'main', commit: head });
});

test('retrying absorbed work accepts a fast-forward only through the reported import', async t => {
  const { root, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const base = git('rev-parse', 'HEAD'), worktree = join(root, 'trial-0001');
  git('worktree', 'add', '-qb', 'foreman/trial-0001', worktree);
  git('-C', worktree, 'commit', '--allow-empty', '-qm', 'Other task work');
  const imported = git('-C', worktree, 'rev-parse', 'HEAD');
  git('branch', 'foreman/other-task', imported);
  git('-C', worktree, 'commit', '--allow-empty', '-qm', 'This task work');
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const task = { id: 'trial-0001', project: project.id, base, worktree } as Task;
  const signal = AbortSignal.timeout(20000);
  const stop = `This task's branch also contains work from foreman/other-task: ${imported.slice(0, 12)} Other task work.`;
  const taskBranches = ['foreman/other-task'];

  git('checkout', '--detach', '-q');
  git('branch', '-f', 'main', imported);
  assert.deepEqual(await latestTaskBase(project, task, signal, worktree, stop, taskBranches), { name: 'main', commit: imported });

  git('branch', '-f', 'foreman/other-task', head);
  git('branch', imported.slice(0, 12), head);
  git('branch', '-f', 'main', head);
  await assert.rejects(latestTaskBase(project, task, signal, worktree, stop, taskBranches), /now points at this task's own work/);
});

test('an unowned branch named by an absorbed-work stop cannot authorize a moved base', async t => {
  const { root, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const base = git('rev-parse', 'HEAD'), worktree = join(root, 'trial-0001');
  git('worktree', 'add', '-qb', 'foreman/trial-0001', worktree);
  git('-C', worktree, 'commit', '--allow-empty', '-qm', 'Unreviewed work');
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  git('branch', 'foreman/fake', head);
  git('checkout', '--detach', '-q');
  git('branch', '-f', 'main', head);
  const task = { id: 'trial-0001', project: project.id, base, worktree } as Task;
  const stop = `This task's branch also contains work from foreman/fake: ${head.slice(0, 12)} Unreviewed work.`;
  await assert.rejects(latestTaskBase(project, task, AbortSignal.timeout(20000), worktree, stop, ['foreman/real']), /now points at this task's own work/);
});
