import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { sizeReport } from '../src/worker/size-tidy.ts';
import { fixture } from './context-fixture.ts';

const file = 'src/ui/styles.css';

test('file tidies measure committed growth, wait for other work, and record only landed savings', async t => {
  const { repo, git, store } = await fixture(t);
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  const write = (path: string, bytes: number) => writeFile(join(repo, path), ' '.repeat(bytes));
  await write(file, 100);
  await write('src/app.ts', 120);
  git('add', 'src');
  execFileSync('git', ['commit', '-qm', 'Old sizes'], { cwd: repo,
    env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - 15 * 86400000).toISOString() } });
  await write(file, 104);
  git('add', file);
  git('commit', '-qm', 'Below the suggestion threshold');
  assert.deepEqual(await sizeReport(repo), [
    { file: 'src/app.ts', size: 120, growth: 0, suggest: false },
    { file, size: 104, growth: 4, suggest: false },
  ]);
  await write(file, 105);
  await write('src/app.ts', 110);
  await write('src/new.js', 90);
  await write('src/ignored.txt', 500);
  git('add', 'src');
  git('commit', '-qm', 'Current sizes');
  await write(file, 130);
  const rows = await sizeReport(repo);
  assert.deepEqual(rows.map(row => row.file), ['src/app.ts', file, 'src/new.js']);
  const [smaller, larger, added] = rows;
  assert.equal(smaller.size, 110);
  assert.equal(smaller.growth, -10);
  assert.equal(smaller.suggest, false);
  assert.equal(larger.size, 105, 'Ignore the uncommitted edit');
  assert.equal(larger.growth, 5, 'Compare with 14 days ago, not the preceding commit');
  assert.equal(larger.suggest, true);
  assert.deepEqual(added, { file: 'src/new.js', size: 90, growth: 90, suggest: false });
  assert.deepEqual(await store.listTasks('trial'), []);
});

test('cancelled or finished-without-landing tidies reset to current committed size', async t => {
  const { repo, git, store } = await fixture(t);
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await writeFile(join(repo, file), 'é');
  git('add', file);
  git('commit', '-qm', 'First size');
  assert.deepEqual(await sizeReport(repo), [{ file, size: 2, growth: null, suggest: false }]);
  for (const state of ['cancelled', 'done'] as const) {
    const task = await store.createTask('trial', { title: `Tidy ${file}`, request: '' });
    await store.updateTask(task.id, task => ({ ...task, state }));
    await writeFile(join(repo, file), state);
    git('add', file);
    git('commit', '-qm', state);
    assert.deepEqual(await sizeReport(repo), [{ file, size: state.length, growth: null, suggest: false }]);
  }
  assert.equal((await store.listTasks('trial')).length, 2);
});
