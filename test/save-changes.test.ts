import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { Task } from '../src/core/types.ts';
import { saveRemainingChanges } from '../src/worker/save-changes.ts';

test('saving remaining changes moves untracked tsx caches out and preserves planned files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-save-changes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo');
  const cache = join(root, 'cache', 'left-out', 'trial-0001');
  execFileSync('git', ['init', '-q', worktree]);
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Foreman Test');
  git('config', 'user.email', 'test@example.invalid');
  const write = async (file: string, content = file) => {
    const path = join(worktree, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  };
  await write('.gitignore', 'ignored/\n');
  await write('tsx-1/tracked.ts', 'original');
  git('add', '--all');
  git('commit', '-qm', 'Base fixture');
  const paths = Array.from({ length: 12 }, (_, i) => 'tsx-501/17963-' + (i === 0 ? 'abc' : String(i).padStart(2, '0'))).sort();
  const planned = ['tsx-1/root.ts', 'app/tsx-1/planned.ts'];
  for (const file of [...paths, ...planned, 'src/answer.ts', 'ignored/tsx-501/cache']) await write(file);
  await write('tsx-1/tracked.ts', 'updated');
  const task = { id: 'trial-0001', title: 'Save changes', project: 'trial', worktree, files: ['./tsx-1/root.ts', 'tsx-1/planned.ts'] } as Task;
  const events: { type: string; text: string; data?: Record<string, unknown> }[] = [];
  const host = {
    store: {
      getProject: async () => ({ subdir: 'app' }),
      path: async (...parts: string[]) => join(root, ...parts),
    },
    event: async (_id: string, type: string, text: string, data?: Record<string, unknown>) => { events.push({ type, text, data }); },
  };
  const save = () => saveRemainingChanges(host, task, new AbortController().signal);
  await save();

  assert.deepEqual(git('diff', 'HEAD^', '--name-only').split('\n'), [...planned, 'src/answer.ts', 'tsx-1/tracked.ts'].sort());
  const leftOut = events.filter(event => event.type === 'left-out');
  assert.equal(leftOut.length, 1);
  const [summary, ...listed] = leftOut[0].text.split('\n');
  assert.match(summary, /^Foreman left 12 temporary files out of the commit/);
  assert.deepEqual(listed, paths);
  assert.deepEqual(leftOut[0].data, { files: paths });
  const movedTo = summary.split('moved them to ')[1].slice(0, -1);
  assert.ok(movedTo.startsWith(cache + '/'));
  for (const file of paths) assert.equal(await readFile(join(movedTo, file), 'utf8'), file);
  assert.equal(git('status', '--porcelain'), '');

  const head = git('rev-parse', 'HEAD');
  await write(paths[0], 'new cache');
  await save();
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(await readFile(join(movedTo, paths[0]), 'utf8'), paths[0]);
  assert.equal(events.filter(event => event.type === 'committed').length, 1);
});
