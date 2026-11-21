import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from '../src/worker/index.ts';
import { fixture } from './server-fixture.ts';

for (const conflict of [false, true]) test(conflict ? 'conflicting undo names the later landing' : 'undo adds a commit and removes both tasks from the release list', async t => {
  const f = await fixture(t);
  const repo = join(f.dir, 'scratch'), remote = join(f.dir, 'remote.git');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  git('remote', 'add', 'origin', remote);
  git('commit', '--allow-empty', '-qm', 'Initial commit');
  await f.store.writeProject({ id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: ['test ! -e message'], agent: 'codex', rules: '' });
  const settings = await f.store.readSettings();
  const stub = { command: '/usr/bin/false' };
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { claude: stub, codex: stub } } });
  const land = async (title: string) => {
    const task = await f.store.createTask('trial', { title, request: title });
    await writeFile(join(repo, 'message'), title + '\n');
    git('add', 'message'); git('commit', '-qm', title, '-m', 'Foreman task ' + task.id);
    git('push', '-q', 'origin', 'main');
    return f.store.updateTask(task.id, task => ({ ...task, state: 'done', landed_commit: git('rev-parse', 'HEAD') }));
  };
  const original = await land('First');
  const later = conflict ? await land('Second') : undefined;
  const url = '/api/tasks/' + original.id + '/undo';
  const preview = await f.json(url);
  assert.equal(preview.data.allowed, true);
  assert.match(preview.data.diff, /^-First$/m);
  assert.deepEqual(preview.data.later, later ? [later.id] : []);
  const undo = (await f.json(url, 'POST')).data.task;
  assert.equal((await f.json(url, 'POST')).status, 409);
  const worker = new Worker(f.store);
  f.beforeClose(() => worker.stop());
  await worker.start();
  for (let attempt = 0; attempt < 400; attempt++) {
    const task = await f.store.getTask(undo.id);
    if (task.state === 'stuck') {
      assert.ok(later, task.needs_you_reason);
      assert.ok(task.needs_you_reason.includes(later.id));
      assert.equal(git('rev-parse', 'origin/main'), later.landed_commit);
      return;
    }
    const marked = (await f.store.getTask(original.id)).undone;
    if (marked) {
      assert.equal(conflict, false);
      assert.ok((await f.store.readEvents(undo.id)).some(event => event.type === 'gate-started'));
      assert.deepEqual(marked, { by: undo.id, commit: git('rev-parse', 'origin/main') });
      assert.equal(git('rev-parse', 'origin/main^'), original.landed_commit);
      assert.equal(git('ls-tree', '--name-only', 'origin/main'), '');
      assert.deepEqual((await f.json('/api/projects/trial/release')).data.waiting, []);
      return;
    }
    await delay(50);
  }
  assert.fail('The undo did not finish');
});

test('a released task offers a manual undo and refuses confirmation', async t => {
  const f = await fixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Shipped', request: 'Change already released' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'done', build: '12' }));
  const url = '/api/tasks/' + task.id + '/undo';
  const preview = (await f.json(url)).data;
  assert.equal(preview.allowed, false);
  assert.equal(preview.manual, true);
  assert.match(preview.reason, /build 12/);
  assert.equal((await f.json(url, 'POST')).status, 409);
});
