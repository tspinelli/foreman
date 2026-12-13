import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { proposeSizeTidies, sizeReport } from '../src/worker/size-tidy.ts';
import { fixture } from './context-fixture.ts';

const file = 'src/ui/styles.css';

async function setup(t: TestContext) {
  const { repo, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const path = await store.path('projects', project.id, 'size-tidy.json');
  const writeSize = (bytes: number) => writeFile(join(repo, file), ' '.repeat(bytes));
  const commitSize = async (bytes: number) => {
    await writeSize(bytes);
    git('add', file);
    git('commit', '-qm', `Set file size to ${bytes} bytes`);
    return git('rev-parse', 'HEAD');
  };
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await mkdir(join(repo, 'test'));
  await writeFile(join(repo, 'test/file-size.test.ts'), `const byteLimits: Record<string, number> = {\n  '${file}': 150,\n};\n`);
  git('add', 'test/file-size.test.ts');
  await commitSize(100);
  const run = () => proposeSizeTidies(store, project);
  const record = async () => JSON.parse(await readFile(path, 'utf8'))[file];
  const tidies = async () => (await store.listTasks(project.id)).filter(task => task.title === `Tidy ${file}`);
  return { store, repo, run, record, tidies, writeSize, commitSize };
}

test('file tidies measure committed growth, wait for other work, and record only landed savings', async t => {
  const { store, repo, run, record, tidies, writeSize, commitSize } = await setup(t);
  await writeSize(110);
  await run();
  assert.deepEqual(await record(), { starting_size: 100 });
  assert.deepEqual(await tidies(), []);
  await commitSize(104);
  await run();
  assert.deepEqual(await tidies(), []);

  const busy = await store.createTask('trial', { title: 'Other work', request: '' });
  await store.updateTask(busy.id, task => ({ ...task, files: [file] }));
  await commitSize(105);
  await run();
  assert.deepEqual(await tidies(), []);
  await store.updateTask(busy.id, task => ({ ...task, state: 'done' }));
  await Promise.all([run(), run()]);
  const [tidy, ...duplicates] = await tidies();
  assert.deepEqual(duplicates, []);
  assert.ok(tidy.backlog);
  assert.match(tidy.request, /search of src, test and scripts[\s\S]*1,000 bytes[\s\S]*page layout gate/);
  assert.equal((await sizeReport(store, repo))[0].tidy_task, tidy.id);

  const landed_commit = await commitSize(90);
  const at = '2026-12-13T12:00:00.000Z';
  await store.appendEvent(tidy.id, { t: at, type: 'done', text: 'Landed.', data: { action: 'landed' } });
  await store.updateTask(tidy.id, task => ({ ...task, state: 'done', landed_commit }));
  await commitSize(93);
  await run();
  assert.deepEqual(await record(), { starting_size: 90, last_tidied: at, bytes_removed: 15 });
  assert.deepEqual(await sizeReport(store, repo), [
    { file, size: 93, ceiling: 150, last_tidied: at, bytes_removed: 15, tidy_task: undefined },
  ]);
});

test('cancelled or finished-without-landing tidies reset to current committed size', async t => {
  const { store, run, record, tidies, commitSize } = await setup(t);
  await run();
  await commitSize(110);
  await run();
  const [cancelled] = await tidies();
  await commitSize(120);
  await store.updateTask(cancelled.id, task => ({ ...task, state: 'cancelled' }));
  await run();
  await run();
  assert.deepEqual(await record(), { starting_size: 120 });
  assert.equal((await tidies()).length, 1);

  await commitSize(126);
  await run();
  const skipped = (await tidies()).find(task => task.id !== cancelled.id)!;
  await store.updateTask(skipped.id, task => ({ ...task, state: 'done' }));
  await run();
  assert.deepEqual(await record(), { starting_size: 126 });
});
