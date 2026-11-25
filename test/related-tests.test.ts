import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { projectTestMinutes, testMinutes } from '../src/server/insights.ts';
import { failedTestFiles, planTests, selectTests } from '../src/worker/related-tests.ts';
import { NightlySuite } from '../src/worker/suite-check.ts';

test('related selection follows transitive imports through cycles and invalidates the map after a dirty edit', async t => {
  const { store, repo, git } = await fixture(t);
  const write = (file: string, source: string) => writeFile(join(repo, file), source);
  for (const [name, source] of Object.entries({
    'value.ts': 'export const value = 1;', 'bridge.ts': "export { value } from './value.js';",
    'direct.test.ts': "import './value.js';", 'hop.test.ts': "require('./entry');",
    'entry.ts': "import './middle';", 'middle.ts': "import './entry'; export * from './bridge';",
    'always.test.ts': '', 'other.test.ts': '', 'more.test.ts': '',
  })) await write(name, source);
  git('add', '.'); git('commit', '-qm', 'Test graph');
  const project = { ...await store.getProject('trial'), gates: { tests_always: ['always.test.ts'] } };
  const select = (...changed: string[]) => selectTests(store, project, repo, changed, t.signal);
  const related = await select('value.ts');
  assert.deepEqual(related.files, ['always.test.ts', 'direct.test.ts', 'hop.test.ts']);
  assert.equal(related.skipped, 2);
  assert.deepEqual((await select('other.test.ts')).files, ['always.test.ts', 'other.test.ts']);
  assert.deepEqual((await select('base.txt')).files, ['always.test.ts']);
  await write('bridge.ts', "export { value } from './value.js'; import(missing);");
  const dirty = await select('value.ts');
  assert.deepEqual(dirty.unresolved, ['dynamic module name']);
  assert.match(dirty.reason!, /Unresolved imports on linked test paths/);
  await write('middle.ts', "import './entry';");
  assert.deepEqual((await select('value.ts')).files, ['always.test.ts', 'direct.test.ts']);
  await write('other.test.ts', "import '@/shared';");
  assert.match((await select('direct.test.ts')).reason!, /aliases/);
});

test('scenario: native related runners resolve aliases from changed source paths', async t => {
  const { store, repo, git } = await fixture(t);
  await writeFile(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }));
  await writeFile(join(repo, 'value.ts'), 'export const value = 1;');
  await writeFile(join(repo, 'alias.test.ts'), "import { value } from '@/value';");
  git('add', '.'); git('commit', '-qm', 'Native alias fixture');
  const project = await store.getProject('trial');
  for (const [template, expected] of [
    ['npx jest --findRelatedTests {files}', /--findRelatedTests .*value\.ts/],
    ['npx vitest related --run {files}', /vitest related .*value\.ts/],
  ] as const) {
    const run = await planTests(store, { ...project, gates: { tests: template } }, repo, ['value.ts'], t.signal);
    assert.match(run?.command ?? '', expected);
    assert.equal(run?.runnerSelected, true);
  }
});

test('scenario: documentation, text references, shared code, type fields and script changes select only the required checks', async t => {
  const { root, store, repo, git } = await fixture(t);
  for (const folder of ['src', 'scripts']) await mkdir(join(repo, folder));
  for (const [file, source] of Object.entries({
    'AGENTS.md': '# Rules', 'src/view.js': 'export const title = "Example";', 'src/design.css': '',
    'src/shared.ts': 'export function alpha() { return 1; }\nexport function beta() { return 2; }\n',
    'src/types.ts': 'export interface Entry {\n  name: string;\n  description?: string;\n}\n',
    'scripts/example.ts': 'export const value = 1;',
    'view.test.ts': "readFile(new URL('./src/view.js', import.meta.url)); const paths = ['src/design.css']; for (const path of paths) readFile(path);",
    'alpha.test.ts': "import { alpha } from './src/shared.ts'; import type { Entry } from './src/types.ts';",
    'beta.test.ts': "import { beta } from './src/shared.ts'; import type { Entry } from './src/types.ts';",
    'smoke.test.ts': "import './src/shared.ts'; import type { Entry } from './src/types.ts';",
  })) await writeFile(join(repo, file), source);
  git('add', '.'); git('commit', '-qm', 'Test selection fixture');
  const project = await store.writeProject({ ...await store.getProject('trial'), gates: { tests: 'node --test {files}', tests_always: ['smoke.test.ts'] } });
  const plan = (...files: string[]) => planTests(store, project, repo, files, t.signal);
  const docs = await plan('AGENTS.md');
  assert.equal(docs?.command, '');
  assert.equal(docs?.skipped, 4);
  assert.deepEqual((await plan('src/view.js'))?.files, ['smoke.test.ts', 'view.test.ts']);
  assert.deepEqual((await plan('src/design.css'))?.files, ['smoke.test.ts', 'view.test.ts']);
  await unlink(join(repo, 'src/view.js'));
  assert.deepEqual((await plan('src/view.js'))?.files, ['smoke.test.ts', 'view.test.ts']);
  assert.deepEqual((await plan('base.txt'))?.files, ['smoke.test.ts']);
  assert.match((await plan('scripts/example.ts'))?.command ?? '', /^node --check .*scripts\/example\.ts/);
  await writeFile(join(repo, 'src/shared.ts'), 'export function alpha() { return 3; }\nexport function beta() { return 2; }\n');
  assert.deepEqual((await plan('src/shared.ts'))?.files, ['alpha.test.ts', 'smoke.test.ts']);
  await writeFile(join(repo, 'src/types.ts'), 'export interface Entry {\n  name: string;\n  description?: string;\n  label?: string;\n}\n');
  const types = await plan('src/types.ts', 'src/view.js');
  assert.deepEqual(types?.files, ['smoke.test.ts', 'view.test.ts']);
  assert.match(types?.command ?? '', /^node --check .*types\.ts.* && /);
  const rerun = await plan('src/shared.ts');
  assert.deepEqual(failedTestFiles(rerun, 'not ok 1 - fails\n  location: ' + join(root, 'repo/alpha.test.ts') + ':1:1\n  ...\n', repo), ['alpha.test.ts']);
});

test('scenario: a nightly full run catches a test outside selection and names the landed task', async t => {
  const { root, store, repo, git } = await fixture(t);
  await store.writeProject({ ...await store.getProject('trial'), gates: { tests: 'node --test {files}', tests_full: 'node --test *.test.js' } });
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'copies') } });
  await writeFile(join(repo, 'smoke.test.js'), '');
  await writeFile(join(repo, 'z-unlinked.test.js'), "throw new Error('nightly regression');");
  git('add', '.'); git('commit', '-qm', 'A landed regression outside the smoke set');
  const task = await store.createTask('trial', { title: 'Change a fixture', request: 'Change a fixture' });
  await store.updateTask(task.id, current => ({ ...current, state: 'done', landed_commit: git('rev-parse', 'HEAD') }));
  const nightly = new NightlySuite(), night = new Date(2026, 10, 25, 1);
  await nightly.pump(store, [], () => false, night);
  assert.equal((await store.listTasks('trial')).length, 1);
  await nightly.pump(store, [], () => true, night);
  await nightly.pump(store, [], () => true, new Date(2026, 10, 25, 2));
  const reports = (await store.listTasks('trial')).filter(task => task.title === 'Nightly tests failed');
  assert.equal(reports.length, 1);
  assert.match(reports[0].request, /z-unlinked\.test\.js/);
  assert.ok(reports[0].request.includes(task.id));
});

test('Usage separates test gates and landings before and after the speed change', () => {
  const event = (minute: number, type: string, data = {}, text = 'Running related tests.') =>
    ({ t: new Date(minute * 60000).toISOString(), type, text, data: { gate: 'tests', ...data } });
  const before = { events: [event(0, 'gate-started'), event(6, 'check-failed'),
    event(9, 'gate-started', { selected: true }, 'Running the full test suite at landing.'), event(12, 'check-passed')] };
  const after = { events: [event(2, 'gate-started', { test_speedup: true }), event(3, 'check-passed'),
    event(5, 'gate-skipped', { selected: true }), event(7, 'gate-started', { test_speedup: true, landing: true }), event(9, 'check-passed')] };
  assert.deepEqual(testMinutes([before, after, { events: [event(8, 'gate-started')] }], 0, Infinity), {
    before: { gate: { runs: 1, median: 6 }, landing: { runs: 1, median: 3 } },
    after: { gate: { runs: 1, median: 1 }, landing: { runs: 1, median: 2 } },
  });
  const data = [{ task: { project: 'trial' }, events: [...before.events, ...after.events.map(e => ({ ...e, data: { ...e.data, narrow_tests: true } }))] }];
  assert.deepEqual(projectTestMinutes(data, 0, Infinity), [{ project: 'trial', before: 9, after: 3 }]);
});

test('recognized test commands are set up at project creation and migrated once at startup', async t => {
  const { store } = await fixture(t);
  const project = await store.getProject('trial');
  const checks = ['cd client && npx playwright test'];
  const legacy = { ...project, checks, gates: { tests: 'node --test --test-concurrency=2 test/*.test.ts' } };
  await store.writeProject(legacy);
  await store.writeSettings({ ...await store.readSettings(), related_tests_migrated: undefined });
  await store.init();
  const migrated = await store.getProject('trial');
  assert.deepEqual(migrated.gates, { tests: 'node --test {files}', tests_full: 'node --test test/*.test.ts' });
  assert.deepEqual(migrated.checks, checks);
  await store.writeProject(legacy);
  await store.init();
  assert.deepEqual((await store.getProject('trial')).gates, legacy.gates);
  const created = await store.saveProject({ name: 'New project', repo: project.repo, base: project.base, gates: legacy.gates });
  assert.deepEqual(created.gates, migrated.gates);
});
