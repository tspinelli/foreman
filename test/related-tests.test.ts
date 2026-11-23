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

test('Usage totals completed gate and landing checks per task before taking the median', () => {
  const event = (minute: number, type: string, selected = false) => ({ t: new Date(minute * 60000).toISOString(), type, text: 'Tests', data: { gate: 'tests', selected } });
  const before = { events: [event(0, 'gate-started'), event(6, 'check-failed'), event(9, 'gate-started'), event(12, 'check-passed')] };
  const after = { events: [event(2, 'gate-started', true), event(3, 'check-passed', true), event(5, 'gate-skipped', true)] };
  assert.deepEqual(testMinutes([before, after, { events: [event(8, 'gate-started')] }], 0, Infinity), {
    before: { tasks: 1, median: 9 }, after: { tasks: 1, median: 1 },
  });
});
