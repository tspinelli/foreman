import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { testMinutes } from '../src/server/insights.ts';
import { selectTests } from '../src/worker/related-tests.ts';

test('related selection follows direct and one-hop imports and invalidates the map after a dirty edit', async t => {
  const { store, repo, git } = await fixture(t);
  const write = (file: string, source: string) => writeFile(join(repo, file), source);
  for (const [name, source] of Object.entries({
    'value.ts': 'export const value = 1;', 'bridge.ts': "export { value } from './value.js';",
    'direct.test.ts': "import './value.js';", 'hop.test.ts': "require('./bridge');",
    'always.test.ts': '', 'other.test.ts': '', 'more.test.ts': '',
  })) await write(name, source);
  git('add', '.'); git('commit', '-qm', 'Test graph');
  const project = { ...await store.getProject('trial'), gates: { tests_always: ['always.test.ts'] } };
  const select = (...changed: string[]) => selectTests(store, project, repo, changed, t.signal);
  const related = await select('value.ts');
  assert.deepEqual(related.files, ['always.test.ts', 'direct.test.ts', 'hop.test.ts']);
  assert.equal(related.skipped, 2);
  assert.deepEqual((await select('other.test.ts')).files, ['always.test.ts', 'other.test.ts']);
  assert.match((await select('base.txt')).reason!, /No test could be linked/);
  await write('bridge.ts', "export { value } from './value.js'; import(missing);");
  assert.deepEqual((await select('value.ts')).unresolved, ['dynamic module name']);
  await write('other.test.ts', "import '@/shared';");
  assert.match((await select('direct.test.ts')).reason!, /aliases/);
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
});

test('startup migrates a recognized gate once and leaves extra checks alone', async t => {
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
});
