import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { attachFailures } from '../src/core/failure-evidence.ts';
import type { ForemanStore } from '../src/core/store.ts';
import type { Task } from '../src/core/types.ts';
import { bugFix, compileSkip, passedCases, proofFailures, proofOutcome, proofSkip, selectProof, unknownRunner, unreadableManifest, unselectableTests, wrapperUnavailable } from '../src/worker/fix-proof.ts';

test('bug reports respect category, plan and owner overrides without treating copy edits as fixes', () => {
  const task = { title: 'Show Save instead of OK', request: 'Show a hint if a file is missing or cannot load.', attachments: [{ name: 'mock.png' }] } as Task;
  assert.equal(bugFix(task), false);
  assert.equal(bugFix({ ...task, request: 'Pressing Edit makes the page jump' }), true);
  assert.equal(bugFix({ ...task, plan: 'This fixes a defect in Edit.' }), true);
  assert.equal(bugFix({ ...task, category: 'refactor', request: 'The page jumps' }), false);
  assert.equal(bugFix({ ...task, category: 'refactor', plan: 'Bug fix: yes' }), true);
  assert.equal(bugFix({ ...task, plan: 'Bug fix: yes', owner_notes: 'Bug fix: no' }), false);
  assert.equal(bugFix({ ...task, title: 'Systemic fix: retry' }), true);
});

test('a nightly failure filed through a notice carries check evidence and requires proof', async () => {
  const task = { title: 'Nightly tests failed', request: 'Investigate the full-suite failures.\nnot ok 1 - edit',
    suggested_from: { source: 'notice:nightly', index: 0, selection: 'nightly' } } as Task;
  const files: { name: string; bytes: Buffer }[] = [];
  await attachFailures({} as ForemanStore, task, [], files);
  assert.equal(files[0].name, 'failure-check.txt');
  assert.match(files[0].bytes.toString(), /not ok 1 - edit/);
  assert.equal(bugFix({ ...task, attachments: files.map(({ name }) => ({ name, url: '' })) }), true);
});

test('base compile and selection skips require alternative proof, test-only changes do not', () => {
  const task = { worker: { result: { summary: '' } } } as Task;
  const overlay = { head: '', blobs: '', paths: ['EditTests.swift'] };
  assert.equal(selectProof('.', 'swift test', new Map(), new Map(), overlay), unselectableTests);
  for (const reason of [compileSkip, unselectableTests]) assert.match(proofOutcome(task, reason, []).failure, /Alternative proof:/);
  const after = new Map([['edit.test.js', "test('edit stays put', () => {});"]]);
  const jsOverlay = { ...overlay, paths: ['edit.test.js'] };
  const invalidManifest = new Map([['package.json', '{']]);
  assert.equal(selectProof('.', 'npm run setup && npm test', new Map(), after, jsOverlay), unknownRunner);
  assert.equal(selectProof('.', 'cd client && node --test {files}', new Map(), after, jsOverlay), unknownRunner);
  assert.equal(selectProof('.', 'npm run setup && npm test', after, after, jsOverlay), undefined);
  assert.equal(selectProof('.', 'just test', invalidManifest, after, jsOverlay), unreadableManifest);
  task.worker!.result!.summary = 'Alternative proof: replayed the saved log against both revisions.';
  assert.equal(proofOutcome(task, compileSkip, []).failure, '');
  assert.match(proofSkip(['test/a.ts', 'fixtures/report.log'])!, /Only tests/);
});

test('wrapper proof selects changed cases and identifies actual Playwright, Jest and pytest outcomes', async () => {
  const before = new Map([['client/package.json', JSON.stringify({ scripts: { test: 'react-scripts test', 'test:ui': 'playwright test' } })]]);
  function select(path: string, text: string, runner = 'just test') {
    const run = selectProof('.', runner, before, new Map([[path, text]]), { head: '', blobs: '', paths: [path] });
    assert.ok(run && typeof run !== 'string');
    return run;
  }
  const name = 'published Help pictures match the seeded demo';
  const client = select('client/src/edit.test.js', "it('edit stays put', () => { const { page } = form; });");
  assert.match(client.command, /^cd 'client' && npm test -- --watchAll=false --runTestsByPath .* -t .*edit stays put.* 'src\/edit.test.js'$/);
  const ui = select('client/tests/help.spec.js', "const { test } = require('@playwright/test');\ntest('help', () => {});");
  assert.match(ui.command, /^cd 'client' && npm run test:ui -- --reporter=list --grep .*help.* 'tests\/help.spec.js'$/);
  assert.deepEqual(ui.files, ['client/tests/help.spec.js']);
  before.set('browser/package.json', '{"scripts":{"test":"playwright test"}}');
  assert.match(select('browser/help.spec.js', "test('help', () => {});").command, /npm run test -- --reporter=list --grep/);
  const browser = select('help.spec.js', "import { test } from '@playwright/test';\ntest('" + name + "', () => {});");
  assert.match(browser.command, /playwright test .*--grep/);
  assert.ok(wrapperUnavailable(browser.proof, { exit: 127, output: 'sh: ./node_modules/.bin/playwright: not found' }));
  assert.ok(!wrapperUnavailable(browser.proof, { exit: 1, output: '1 failed' }));
  assert.ok(!wrapperUnavailable(browser.proof, { exit: 1, output: '✘  1 help.spec.js:1:1 › ' + name + ' (2s)\nsh: x: not found' }));
  assert.ok(!wrapperUnavailable(browser.proof, { exit: 127, output: '✓  1 help.spec.js:1:1 › ' + name + ' (12ms)\nsh: x: not found' }));
  const log = await readFile(new URL('./fixtures/db-0072.txt', import.meta.url), 'utf8');
  assert.deepEqual(proofFailures(log, browser.proof.names), [name]);
  assert.deepEqual(proofFailures('✘  1 help.spec.js:1:1 › ' + name + ' (2s)', [name]), [name]);
  assert.ok(passedCases('✓  1 help.spec.js:1:1 › ' + name + ' (12ms)', [name]));
  const jest = select('a.test.js', "it.each([1,2])('row %s', () => {});", 'npm test');
  assert.match(jest.command, /npm test -- .*row \.\*/);
  assert.deepEqual(proofFailures('● row 1', jest.proof.names), ['row 1']);
  const py = select('test_edit.py', 'def test_edit():\n    assert edit()');
  assert.match(py.command, /pytest .*test_edit/);
  assert.deepEqual(proofFailures('test_edit.py::test_edit FAILED [100%]', py.proof.names), ['test_edit']);
  assert.ok(passedCases('test_edit.py::test_edit PASSED [100%]', py.proof.names));
});

test('dynamic and escaped names match real cases and zero tests never prove a pass', () => {
  const path = 'edit.test.js';
  const source = "test('scenario: x ' + name, () => {});\ntest(`edit ${id}`, () => {});\ntest('can\\'t edit', () => {});";
  const run = selectProof('.', 'node --test', new Map(), new Map([[path, source]]), { head: '', blobs: '', paths: [path] });
  assert.ok(run && typeof run !== 'string');
  assert.equal(passedCases('# tests 0', run.proof.names), false);
  const names = ['scenario: x first', 'edit 2', "can't edit"];
  assert.deepEqual(proofFailures(names.map(n => 'not ok 1 - ' + n).join('\n'), run.proof.names), names);
});

test('failure evidence redacts a Bearer value before the log tail cuts through it', async () => {
  const store: Pick<ForemanStore, 'readRunLog'> = { readRunLog: async () => 'Bearer synthetic-tailmarker\n' + 'x'.repeat(11989) };
  const files: { name: string; bytes: Buffer }[] = [];
  const source: Pick<Task, 'id' | 'attachments' | 'gates'> = { id: 'trial-0001', attachments: [],
    gates: [{ key: 'tests', name: 'Tests', why: '', status: 'failed', detail: '', rounds: 1, log: 'tests.log' }] };
  await attachFailures(store as ForemanStore, { title: 'Fix regression', links: [source.id] } as Task, [source as Task], files);
  assert.doesNotMatch(files[0].bytes.toString(), /tailmarker/);
});
