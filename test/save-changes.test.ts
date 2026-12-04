import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ForemanStore } from '../src/core/index.ts';
import { saveMergeAttempt } from '../src/worker/merge-state.ts';
import type { Project, Task } from '../src/core/types.ts';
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
      getProject: async () => ({ id: 'trial', name: 'Trial', repo: worktree, subdir: 'app', setup: '', checks: [] }),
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

async function sharedSaveFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-save-shared-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo');
  execFileSync('git', ['init', '-q', worktree]);
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();
  await writeFile(join(worktree, '.gitignore'), 'app/inputs/\n');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'core.excludesFile', '/dev/null');
  git('add', '.gitignore');
  git('commit', '-qm', 'Base fixture');
  await mkdir(join(worktree, 'app'));
  const project: Project = { id: 'trial', name: 'Trial', repo: worktree, subdir: 'app', setup: '', checks: [], share: ['inputs'] };
  const task = { id: 'trial-0001', title: 'Save changes', project: project.id, worktree } as Task;
  const events: { type: string; text: string }[] = [];
  const host = {
    store: { getProject: async () => project, path: async (...parts: string[]) => join(root, ...parts) },
    event: async (_id: string, type: string, text: string) => { events.push({ type, text }); },
  };
  const save = () => saveRemainingChanges(host, task, new AbortController().signal);
  return { root, worktree, project, git, events, save };
}

test('saving remaining changes leaves unreadable shared files out of the commit', async t => {
  const { worktree, project, git, events, save } = await sharedSaveFixture(t);
  const inputs = join(worktree, 'app/inputs'), env = join(inputs, '.env');
  const data = join(inputs, 'data.json');
  const base = git('rev-parse', 'HEAD');
  const removed = (path: string) => ({ type: 'share', text: `Removed ${path} from the task copy because agents may not read it.` });
  await mkdir(inputs);
  await writeFile(env, 'dummy fixture');
  await writeFile(data, '{}');
  await save();
  await assert.rejects(lstat(env), { code: 'ENOENT' });
  assert.equal(await readFile(data, 'utf8'), '{}');
  assert.equal(git('rev-parse', 'HEAD'), base);
  assert.deepEqual(events, [removed('inputs/.env')]);
  events.length = 0;

  const nested = join(inputs, 'tsx-1/.env'), staged = join(inputs, 'staged.key');
  await writeFile(join(worktree, '.gitignore'), '');
  await writeFile(env, 'dummy fixture');
  await mkdir(dirname(nested));
  await writeFile(nested, 'dummy fixture');
  await writeFile(staged, 'dummy fixture');
  git('add', '-f', 'app/inputs/staged.key');
  await writeFile(staged, 'updated fixture');
  await save();
  assert.deepEqual(git('diff', base, 'HEAD', '--name-only').split('\n'), ['.gitignore', 'app/inputs/data.json']);
  for (const file of [env, nested, staged]) await assert.rejects(lstat(file), { code: 'ENOENT' });
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(events.filter(event => event.type === 'share').sort((a, b) => a.text.localeCompare(b.text)),
    ['inputs/.env', 'inputs/staged.key', 'inputs/tsx-1/.env'].map(removed));
  assert.ok(!events.some(event => event.type === 'left-out' && event.text.includes('inputs/tsx-1/.env')));

  project.share_agents = { 'inputs/.env': true };
  await writeFile(env, 'granted fixture');
  await save();
  assert.equal(git('diff', 'HEAD^', 'HEAD', '--name-only'), 'app/inputs/.env');
});

test('saving remaining changes refuses a shared folder replaced by a symbolic link', async t => {
  const { root, worktree, save } = await sharedSaveFixture(t);
  const outside = join(root, 'outside'), env = join(outside, '.env');
  await mkdir(outside);
  await writeFile(env, 'dummy fixture');
  await symlink(outside, join(worktree, 'app/inputs'));
  await assert.rejects(save(), /Shared paths cannot pass through a symbolic link\./);
  assert.ok((await lstat(env)).isFile());
});

test('saving an unfinished merge drops unreadable shared files from the snapshot and patch', async t => {
  const { root, worktree, project, git, events } = await sharedSaveFixture(t);
  await writeFile(join(worktree, '.gitignore'), '');
  const conflict = join(worktree, 'answer.js');
  await writeFile(conflict, 'base\n');
  git('add', '.'); git('commit', '-qm', 'Prepare conflict');
  git('checkout', '-qb', 'incoming');
  await writeFile(conflict, 'incoming\n');
  const inherited = 'app/inputs/.env.example';
  await mkdir(join(worktree, 'app/inputs'));
  await writeFile(join(worktree, inherited), 'incoming fixture\n');
  git('add', '-f', inherited);
  git('commit', '-qam', 'Incoming edit');
  git('checkout', '-q', '-b', 'task', 'HEAD^');
  await writeFile(conflict, 'task\n');
  git('commit', '-qam', 'Task edit');
  assert.throws(() => git('merge', 'incoming'), { status: 1 });
  assert.equal(git('ls-files', '-u', '--', 'answer.js').split('\n').length, 3);

  await writeFile(join(worktree, inherited), 'edited fixture\n');
  const withheld = ['app/inputs/.env', 'app/inputs/staged.key'];
  for (const file of withheld) await writeFile(join(worktree, file), 'dummy fixture');
  await writeFile(join(worktree, 'app/inputs/data.json'), '{}');
  git('add', '-f', withheld[1]);
  const task = { id: 'trial-0001', project: project.id, worktree } as Task;
  const store = {
    taskFile: async () => join(root, 'task.json'),
    path: async (...parts: string[]) => join(root, ...parts),
    getProject: async () => project,
    appendEvent: async (_id: string, { type, text }: { type: string; text: string }) => { events.push({ type, text }); },
  } as unknown as ForemanStore;
  const saved = await saveMergeAttempt(store, task, new AbortController().signal);
  assert.ok(saved);
  const paths = git('ls-tree', '-r', '--name-only', saved.ref).split('\n');
  assert.ok(paths.includes('app/inputs/data.json'));
  const patchPaths = git('apply', '--numstat', '-z', saved.patch).split('\0')
    .map(entry => entry.split('\t')[2]);
  assert.ok(patchPaths.includes(inherited));
  assert.equal(git('show', `${saved.ref}:${inherited}`), 'edited fixture');
  assert.equal(await readFile(join(worktree, inherited), 'utf8'), 'edited fixture\n');
  assert.equal(git('show', `:${inherited}`), 'incoming fixture');
  for (const file of withheld) {
    assert.ok(!paths.includes(file), file + ' was saved in the snapshot');
    assert.ok(!patchPaths.includes(file), file + ' was saved in the patch');
    await assert.rejects(lstat(join(worktree, file)), { code: 'ENOENT' });
  }
  assert.deepEqual(events, ['inputs/.env', 'inputs/staged.key'].map(file => ({
    type: 'share', text: `Removed ${file} from the task copy because agents may not read it.`,
  })));
});
