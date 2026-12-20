import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ForemanStore, Task } from '../src/core/index.ts';
import { Environment, preflight, waiting } from '../src/worker/environment.ts';

test('a missing task folder keeps the task waiting until that folder is restored', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-environment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'task-copy');
  let task = { id: 'trial-0001', state: 'running', worker: {} } as Task;
  const store = {
    root,
    async updateTask(id: string, update: (current: Task) => Task) {
      assert.equal(id, task.id);
      task = update(task);
    },
  } as unknown as ForemanStore;

  await assert.rejects(preflight(folder), error => {
    assert.ok(error instanceof Environment);
    assert.match(error.issue.message, /The task folder is missing/);
    assert.equal(error.issue.folder, folder);
    task.worker!.environment = { ...error.issue, until: 0 };
    return true;
  });

  assert.equal(await waiting(store, task), true);
  assert.ok(task.worker!.environment!.until > Date.now());
  assert.equal(task.worker!.environment_retry, undefined);

  await mkdir(folder);
  task.worker!.environment!.until = 0;
  assert.equal(await waiting(store, task), false);
  assert.equal(task.worker!.environment, undefined);
});
