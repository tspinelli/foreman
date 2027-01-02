import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { AutomaticSourceTidy, requestTidy, sizeReport, sourceTidyWaits, tidyReport } from '../src/worker/size-tidy.ts';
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

test('source scan finds unused JavaScript names, unimported exports and cross-file duplicates', async t => {
  const { repo } = await fixture(t);
  await mkdir(join(repo, 'src'));
  await mkdir(join(repo, 'test'));
  await writeFile(join(repo, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { types: [], target: 'esnext', module: 'esnext' }, include: ['src', 'test'],
  }));
  const block = Array.from({ length: 8 }, (_, index) => `console.log(${index});`).join('\n');
  await writeFile(join(repo, 'src/a.js'), `export function unusedExport(unusedParam) {\n  const unusedLocal = 1;\n}\nexport const used = true;\n${block}\n`);
  await writeFile(join(repo, 'src/b.js'), `${block}\nimport('./x.js').then(m => m.page);`);
  await writeFile(join(repo, 'src/x.js'), 'export const page = true;');
  await writeFile(join(repo, 'test/a.js'), "import { used as alias } from '../src/a.js';\nconsole.log(alias);");
  const script = new URL('../scripts/scan-source-tidy.ts', import.meta.url);
  const findings = JSON.parse(execFileSync(process.execPath, [fileURLToPath(script), repo,
    JSON.stringify({ targets: ['src/a.js', 'src/x.js'], files: ['src/a.js', 'src/b.js', 'src/x.js', 'test/a.js'] })], { encoding: 'utf8' }));
  assert.match(findings['src/a.js'].join('\n'), /unusedParam/);
  assert.match(findings['src/a.js'].join('\n'), /unusedLocal/);
  assert.ok(!findings['src/x.js'].includes('No import found for export page.'));
  assert.ok(findings['src/a.js'].includes('No import found for export unusedExport.'));
  assert.ok(!findings['src/a.js'].includes('No import found for export used.'));
  assert.match(findings['src/a.js'].join('\n'), /8 duplicate lines with src\/b.js at line 1/);
});

async function tidyFixture(t: import('node:test').TestContext) {
  const { store, repo, git } = await fixture(t);
  await store.writeProject({ ...await store.getProject('trial'), id: 'foreman', name: 'Foreman' });
  await store.writeSettings({ ...await store.readSettings(), projects: ['trial', 'foreman'] });
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await writeFile(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { types: [] }, include: ['src'] }));
  const source = 'src/ui/entry.js';
  await writeFile(join(repo, source), 'export const unusedEntry = 1;\n');
  git('add', '.');
  execFileSync('git', ['commit', '-qm', 'Old source'], { cwd: repo,
    env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - 15 * 86400000).toISOString() } });
  await writeFile(join(repo, source), '\n// This file has grown.\nexport const unusedEntry = 1;\n');
  git('add', source);
  git('commit', '-qm', 'Current source');
  return { store, source };
}

test('Machine tidy action files a Foreman task with scan findings and behavior-preserving instructions', async t => {
  const { store, source } = await tidyFixture(t);
  assert.equal(tidyReport(store), undefined, 'Machine can render before the scan completes');
  const task = await requestTidy(store, source);
  assert.ok(task);
  assert.equal(task.project, 'foreman');
  assert.equal(task.title, 'Tidy ' + source);
  assert.match(task.request, /Remove unused code and merge duplicated blocks while preserving behavior/);
  assert.match(task.request, /Keep existing tests passing unchanged, except related tests that directly reference removed code/);
  assert.match(task.request, /No import found for export unusedEntry/);
  assert.equal((await requestTidy(store, source))?.id, task.id);
  assert.ok(tidyReport(store)?.[0].findings?.length);
});

test('automatic tidy waits for queued work, files once, and honors recent cancellation', async t => {
  const { store, source } = await tidyFixture(t);
  const other = await store.createTask('trial', { title: 'Other work', request: 'Change a file.' });
  const tidy = new AutomaticSourceTidy();
  assert.equal(tidy.poll(store, [other], () => true), undefined);
  // A task may be queued after the worker took its snapshot.
  await tidy.poll(store, [], () => true);
  assert.deepEqual(await store.listTasks('foreman'), []);
  await store.updateTask(other.id, task => ({ ...task, state: 'done' }));
  await Promise.all([new AutomaticSourceTidy(), new AutomaticSourceTidy()].map(worker =>
    worker.poll(store, [], () => true)));
  const tasks = await store.listTasks('foreman');
  assert.equal(tasks.length, 1);
  const [task] = tasks;
  assert.equal(task.title, 'Tidy ' + source);
  assert.equal(task.state, 'inbox');
  assert.equal(sourceTidyWaits(task, [task], () => true), false);
  assert.equal(sourceTidyWaits(task, [task, other], () => true), true);
  await store.updateTask(task.id, current => ({ ...current, state: 'cancelled', request: current.request.replace('unusedEntry', 'oldFinding') }));
  await new AutomaticSourceTidy().poll(store, await store.listTasks(), () => true);
  assert.equal((await store.listTasks('foreman')).length, 1);
});
