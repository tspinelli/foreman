import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './context-fixture.ts';
import { projectTestMinutes } from '../src/server/insights.ts';
import { useLearnedRules } from '../src/worker/learned-rules.ts';
import { baselineCommand, failedTestFiles, nodeCommand, parallelFiles, planTests, selectTests, testConcurrency, testDetails, testSlot } from '../src/worker/related-tests.ts';
import { setMachineReader } from '../src/worker/machine.ts';
import { taskNotices } from '../src/core/task-notices.ts';
import { NightlySuite, reportNightlyResult, reportSuiteFailure } from '../src/worker/suite-check.ts';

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

test('UI changes add the page smoke test to the configured smoke tests', async t => {
  const { store, repo } = await fixture(t);
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await mkdir(join(repo, 'test'));
  await writeFile(join(repo, 'src/ui/styles.css'), '');
  await writeFile(join(repo, 'test/always.test.ts'), '');
  await writeFile(join(repo, 'test/ui-smoke.test.ts'), '');
  const project = { ...await store.getProject('trial'), gates: { tests_always: ['test/always.test.ts'] } };
  const select = (file: string) => selectTests(store, project, repo, [file], t.signal);
  assert.deepEqual((await select('src/ui/styles.css')).files, ['test/always.test.ts', 'test/ui-smoke.test.ts']);
  assert.deepEqual((await select('base.txt')).files, ['test/always.test.ts']);
});

for (const file of ['src/ui/page-machine.js', 'src/server/waiting.ts', 'src/ui-other/page-machine.js']) {
  test(`UI route check selection for ${file}`, async t => {
    const { store, repo } = await fixture(t);
    await mkdir(join(repo, dirname(file)), { recursive: true });
    await writeFile(join(repo, file), '');
    await mkdir(join(repo, 'test'));
    const routes = 'test/ui-api.test.ts';
    await copyFile(new URL('./ui-api.test.ts', import.meta.url), join(repo, routes));
    await writeFile(join(repo, 'ordinary.test.ts'), "const folder = 'src/ui/';");
    const project = { ...await store.getProject('trial'), gates: { tests_always: ['ordinary.test.ts'] } };
    const result = await selectTests(store, project, repo, [file], t.signal);
    assert.equal(result.files.includes(routes), file.startsWith('src/ui/') || file.startsWith('src/server/'));
  });
}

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
  await writeFile(join(repo, 'view.test.ts'), 'const alpha = "unrelated";');
  await writeFile(join(repo, 'extra.test.ts'), "import './src/shared.ts';");
  await writeFile(join(repo, 'another.test.ts'), '');
  const narrowed = await selectTests(store, project, repo, ['src/shared.ts'], t.signal);
  assert.deepEqual(narrowed.files, ['alpha.test.ts', 'smoke.test.ts']);
  await writeFile(join(repo, 'extra.test.ts'), "import { alpha } from './src/shared.ts';");
  const common = await selectTests(store, project, repo, ['src/shared.ts'], t.signal);
  assert.deepEqual(common.files, ['alpha.test.ts', 'beta.test.ts', 'extra.test.ts', 'smoke.test.ts']);
  assert.match(common.reason!, /Selection exceeds half the suite.*alpha/);
  await unlink(join(repo, 'extra.test.ts'));
  await unlink(join(repo, 'another.test.ts'));
  await writeFile(join(repo, 'src/new-view.js'), 'export const title = "New";');
  await writeFile(join(repo, 'new-view.test.ts'), "import './src/new-view.js';");
  await writeFile(join(repo, 'view.test.ts'), "import './src/new-view.js';");
  assert.deepEqual((await plan('src/new-view.js'))?.files, ['new-view.test.ts', 'smoke.test.ts']);
  git('add', 'src/new-view.js', 'new-view.test.ts');
  assert.deepEqual((await planTests(store, project, repo, ['src/new-view.js', 'new-view.test.ts'], t.signal, true))?.files,
    ['new-view.test.ts', 'smoke.test.ts']);
});

test('scenario: listed exports narrow related tests and internal edits include direct importers', async t => {
  const { store, repo, git } = await fixture(t);
  const source = [
    'const fallback = 1;',
    'function read() { return fallback; }',
    'export class Reader {',
    '  private value() { return fallback; }',
    '  read() { return this.value(); }',
    '}',
    'export {',
    '  read as lookup,',
    '};',
  ].join('\n') + '\n';
  for (const [file, contents] of Object.entries({
    'shared.ts': source,
    'bridge.ts': "export { lookup } from './shared.ts';",
    'lookup.test.ts': "import { lookup } from './bridge.ts';",
    'direct.test.ts': "import './shared.ts';",
    'other.test.ts': "import './bridge.ts';",
    'smoke.test.ts': '',
  })) await writeFile(join(repo, file), contents);
  git('add', '.'); git('commit', '-qm', 'Listed export fixture');
  const project = { ...await store.getProject('trial'), gates: { tests: 'node --test {files}', tests_always: ['smoke.test.ts'] } };
  const edit = async (next: string, landing = false) => {
    await writeFile(join(repo, 'shared.ts'), next);
    return planTests(store, project, repo, ['shared.ts'], t.signal, landing);
  };
  const listed = await edit(source.replace('function read() { return fallback;', 'function read() { return fallback + 1;'));
  assert.deepEqual(listed?.files, ['lookup.test.ts', 'smoke.test.ts']);
  assert.match(listed?.reason ?? '', /Matched changed names.*\(lookup\)/);
  for (const next of [source.replace('fallback = 1', 'fallback = 2'),
    source.replace('private value() { return fallback;', 'private value() { return fallback + 1;')]) {
    const internal = await edit(next);
    assert.deepEqual(internal?.files, ['direct.test.ts', 'smoke.test.ts']);
    assert.match(internal?.reason ?? '', /outside exported names.*direct importers and smoke tests/);
  }
  const mixed = await edit(source.replace('fallback = 1', 'fallback = 2')
    .replace('function read() { return fallback;', 'function read() { return fallback + 1;'), true);
  assert.deepEqual(mixed?.files, ['direct.test.ts', 'lookup.test.ts', 'smoke.test.ts']);
  assert.match(mixed?.reason ?? '', /outside exported names.*direct importers and smoke tests/);
});

test('the Foreman import graph narrows createTask edits and sends local renames to smoke tests', async t => {
  const { store, repo, git } = await fixture(t);
  const original = fileURLToPath(new URL('../', import.meta.url));
  const paths = execFileSync('git', ['-C', original, 'ls-files', '-z', '--', 'src', 'test'], { encoding: 'utf8' })
    .split('\0').filter(file => /\.(?:ts|js)$/.test(file) && existsSync(join(original, file)));
  for (const file of paths) {
    await mkdir(join(repo, dirname(file)), { recursive: true });
    await copyFile(join(original, file), join(repo, file));
  }
  git('add', '.'); git('commit', '-qm', 'Foreman import graph');
  const smoke = 'test/file-size.test.ts';
  const project = { ...await store.getProject('trial'), gates: { tests_always: [smoke] } };
  const file = 'src/core/store.ts';
  const suite = paths.filter(path => /^test\/[^/]+\.test\.ts$/.test(path));
  const select = () => selectTests(store, project, repo, [file], t.signal, undefined, 'HEAD', suite);
  const source = await readFile(join(repo, file), 'utf8');
  const edit = source.replace('if (counter > 9999)', 'if (counter > 9998)');
  assert.notEqual(edit, source);
  await writeFile(join(repo, file), edit);
  const related = await select();
  assert.ok(related.files.length < suite.length / 3);
  assert.ok(related.files.includes('test/server.test.ts'));
  assert.match(related.reason!, /createTask is used by more than a third of tests/);
  const rename = source.replace(/\bcounter\b/g, 'taskNumber');
  assert.notEqual(rename, source);
  await writeFile(join(repo, file), rename);
  const local = await select();
  assert.deepEqual(local.files, [smoke, 'test/task-stop.test.ts', 'test/type-check.test.ts']);
  assert.match(local.reason!, /No changed exported names/);
});

test('Foreman tracks matching nightly failures separately from pre-release failures', async t => {
  const { store } = await fixture(t);
  const project = { ...await store.getProject('trial'), repo: fileURLToPath(new URL('../', import.meta.url)) };
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 18, 1).getTime() });
  const report = (detail?: string) => reportNightlyResult(store, project, 'HEAD', detail, t.signal);
  await report("not ok 1 - edit\n  location: 'editor.test.ts:10:3'");
  await reportSuiteFailure(store, project, 'HEAD', 'not ok 1 - edit', 'Pre-release', t.signal);
  t.mock.timers.tick(86400000);
  await report("not ok 2 - open\nnot ok 3 - edit\n  location: 'editor.test.ts:12:5'");
  const [release, repeat] = await taskNotices(store);
  assert.equal(repeat.seen, 2);
  assert.ok(!repeat.resolved);
  t.mock.timers.tick(86400000);
  await report('not ok 1 - save');
  const rows = await taskNotices(store);
  assert.deepEqual(rows.map(n => [n.kind, n.level, n.seen, !!n.resolved]), [
    ['nightly', 'suggestion', 1, false],
    ['pre-release', 'needs-you', 1, false],
    ['nightly', 'suggestion', 2, true],
  ]);
  assert.deepEqual(await store.listTasks('trial'), []);
  t.mock.timers.tick(86400000);
  await report();
  assert.deepEqual(await taskNotices(store), [{ ...rows[0], resolved: true }, release, rows[2]]);
});

test('scenario: a nightly full run catches a test outside selection and names the landed task', async t => {
  const { root, store, repo, git } = await fixture(t);
  await store.writeProject({ ...await store.getProject('trial'), gates: { tests: 'node --test {files}', tests_full: 'node --test --test-reporter=tap *.test.js' } });
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'copies') } });
  await writeFile(join(repo, 'smoke.test.js'), '');
  await writeFile(join(repo, 'a-unlinked.test.js'), `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('early nightly failure', () => assert.fail('nightly regression'));
  `);
  await writeFile(join(repo, 'z-noisy.test.js'), "for (let i = 0; i < 1000; i++) console.log('Passing test output '.repeat(5));");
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
  assert.match(reports[0].request, /not ok \d+ - early nightly failure/);
  assert.match(reports[0].request, /location: ['"]?a-unlinked\.test\.js:\d+:\d+/);
  assert.match(reports[0].request, /error: ['"]?nightly regression/);
  assert.doesNotMatch(reports[0].request, /Passing test output/);
  assert.ok(reports[0].request.includes(task.id));
  assert.match(reports[0].request, /duration_ms: \d/);
  await store.updateTask(reports[0].id, current => ({
    ...current, request: current.request.replace(/duration_ms: [^\n]+/g, 'duration_ms: 999999999'),
  }));
  await nightly.pump(store, [], () => true, new Date(2026, 10, 26, 1));
  assert.deepEqual((await store.listTasks('trial')).filter(task => task.title === 'Nightly tests failed').map(task => task.id), [reports[0].id]);
});

test('Usage separates test gates and landings before and after the speed change', () => {
  const event = (minute: number, type: string, data = {}, text = 'Running related tests.') =>
    ({ t: new Date(minute * 60000).toISOString(), type, text, data: { gate: 'tests', narrow_tests: true, ...data } });
  const before = { task: { project: 'trial' }, events: [event(0, 'gate-started'), event(6, 'check-failed'),
    event(9, 'gate-started', {}, 'Running the full test suite at landing.'), event(12, 'check-passed')] };
  const after = { task: before.task, events: [event(2, 'gate-started', { test_speedup: true }), event(3, 'check-passed'),
    event(5, 'gate-skipped'), event(7, 'gate-started', { test_speedup: true, landing: true, narrow_tests: false }), event(9, 'check-passed')] };
  for (const task of [before, after]) {
    const [usage] = projectTestMinutes([task], 0, Infinity);
    assert.equal(usage.related?.runs, 1);
    assert.equal(usage.full?.runs, 1);
  }
});

test('Usage averages test runtime, wait and completed checks per task and test mode', () => {
  const event = (minute: number, type: string, data = {}) =>
    ({ t: new Date(minute * 60000).toISOString(), type, text: '', data });
  const check = (minute: number, narrow_tests: boolean, wait: number, runtime: number) => {
    const gate = { gate: 'tests', narrow_tests };
    const command = { command: 'test', origin: 'landing-check' };
    return [
      event(minute, 'gate-started', gate),
      event(minute, 'stage-command-start', { command: 'setup', origin: 'prepare' }),
      event(minute + wait, 'stage-command-end', { command: 'setup', origin: 'prepare' }),
      event(minute + wait, 'stage-command-start', command),
      event(minute + wait + runtime, 'stage-command-end', command),
      event(minute + wait + runtime + 3, 'check-passed', gate),
    ];
  };
  const data = [
    { task: { project: 'trial' }, events: [...check(0, false, 4, 6), ...check(15, true, 8, 2), ...check(30, true, 2, 2)] },
    { task: { project: 'trial' }, events: [...check(0, true, 0, 2), ...check(50, false, 10, 10)] },
    { task: { project: 'legacy' }, events: [event(0, 'gate-started', { gate: 'tests' }), event(5, 'check-failed', { gate: 'tests' })] },
    { task: { project: 'fallback' }, events: check(0, true, 0, 2).map(e =>
      e.type === 'check-passed' ? { ...e, text: 'Tests passed: Ran 5 of 5 test files.' } : e) },
  ];
  assert.deepEqual(projectTestMinutes(data, 0, 45 * 60000), [
    { project: 'trial', full: { running: 6, waiting: 4, runs: 1 }, related: { running: 3, waiting: 5, runs: 1.5 } },
    { project: 'legacy', full: { running: null, waiting: null, runs: 1 }, related: null },
    { project: 'fallback', full: { running: 2, waiting: 0, runs: 1 }, related: null },
  ]);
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

test('automatic Node test concurrency still drops during a CPU spike below the minute hold threshold', async t => {
  const { store } = await fixture(t);
  let instantCpuPercent = 97, recentHighLoad = false;
  setMachineReader(() => ({ cores: 10, memory: 16 * 1024 ** 3, load: [15.1, 0, 0], pressure: 'normal',
    cpuPercent: 35, instantCpuPercent, recentHighLoad }));
  t.after(() => setMachineReader());
  const project = await store.getProject('trial');
  assert.equal(await testConcurrency(store, project), 4);
  instantCpuPercent = 85;
  recentHighLoad = true;
  assert.equal(await testConcurrency(store, project), 4);
  recentHighLoad = false;
  assert.equal(await testConcurrency(store, project), 8);
});

test('automatic Node test concurrency leaves two cores free and falls under pressure', async t => {
  const { store, repo, git } = await fixture(t);
  const project = await store.writeProject({ ...await store.getProject('trial'), gates: { tests: 'node --test {files}' } });
  let cpuPercent = 0;
  setMachineReader(() => ({ cores: 10, memory: 16 * 1024 ** 3, load: [0, 0, 0], cpuPercent }));
  t.after(() => setMachineReader());
  assert.equal(await testConcurrency(store, project), 8);
  await store.writeSettings({ ...await store.readSettings(), test_files_at_once: 6 });
  assert.equal(await testConcurrency(store, project), 6);
  cpuPercent = 95;
  assert.equal(await testConcurrency(store, project), 3);

  await mkdir(join(repo, 'test/fixtures'), { recursive: true });
  await writeFile(join(repo, 'test/fixtures/run-alone.json'), '["b.test.ts"]');
  await writeFile(join(repo, 'a.test.ts'), '// Regular test');
  await writeFile(join(repo, 'b.test.ts'), '');
  git('add', '.'); git('commit', '-qm', 'Serial smoke-test fixture');
  assert.deepEqual((await planTests(store, project, repo, ['base.txt'], t.signal))?.files, ['a.test.ts']);
  assert.deepEqual((await planTests(store, project, repo, ['b.test.ts'], t.signal))?.files, ['b.test.ts']);

  const files = ['a.test.ts', 'b.test.ts'], node = { template: 'node --test {files}', concurrency: 3, alone: ['b.test.ts'] };
  const command = nodeCommand(node, files);
  assert.match(command, /--test-concurrency=3 .*a\.test\.ts.*# Foreman serial test group.*--test-concurrency=1 .*b\.test\.ts/);
  const run = { command, full: false, files, skipped: 1, node };
  assert.match(testDetails(run, '# duration_ms 4000\n# Foreman serial test group\n# duration_ms 2000\n').detail,
    /^Ran 2 of 3 test files\. Serial tests took 2\.0 s\./);
});

test('Node test plans keep learned files in parallel until the rule takes effect', async t => {
  const { store, repo } = await fixture(t);
  const files = ['configured.test.ts', 'learned.test.ts', 'regular.test.ts'];
  for (const file of files) await writeFile(join(repo, file), '');
  const project = await store.writeProject({ ...await store.getProject('trial'),
    gates: { tests: 'node --test {files}', tests_full: 'node --test *.test.ts', tests_full_at_landing: true,
      tests_alone: [files[0]], test_files_at_once: 4 },
    test_isolation: [{ file: files[1], learned: true, at: Date.now(), task: 'trial-0001', test: 'example', failure: 'failed in parallel' }],
  });
  const plan = () => planTests(store, project, repo, files, t.signal, true);
  assert.deepEqual((await plan())?.node?.alone, [files[0]]);
  let inEffect = false;
  useLearnedRules(store, { async inEffect() { return inEffect; }, async report() {} });
  const trial = await plan();
  assert.deepEqual(trial?.node?.alone, [files[0]]);
  assert.deepEqual(parallelFiles(trial), files.slice(1));
  inEffect = true;
  assert.deepEqual((await trial?.refreshIsolation?.())?.node?.alone, files.slice(0, 2));
});

test('Node baseline and failed-file commands retain run-alone protection', async t => {
  const { store } = await fixture(t);
  const project = await store.getProject('trial');
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts'];
  const node = { template: 'node --test {files}', concurrency: 3, alone: ['b.test.ts'] };
  const run = { command: nodeCommand(node, files), files, node, full: false, skipped: 0 };
  for (const selection of [['b.test.ts'], ['a.test.ts', 'b.test.ts']]) {
    const command = baselineCommand(run, selection, node.template)!;
    assert.notEqual(command, run.command);
    const slot = testSlot(run, command, project);
    assert.equal(slot?.scope, project.repo);
    assert.equal(slot?.isolated, true);
    assert.equal(slot?.cores, node.concurrency);
  }
});
