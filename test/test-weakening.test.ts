import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reviewDecisionChoices, reviewRounds } from '../src/core/review-rounds.ts';
import type { RunReceipt, Task, TaskEvent } from '../src/core/types.ts';
import type { Context } from '../src/worker/index.ts';
import { fittedDiff, runReview } from '../src/worker/reviews.ts';
import { assertionFixInstructions, describeAssertionLoss } from '../src/worker/test-scan-detail.ts';
import { fixture } from './worker-fixture.ts';
import { testRisks } from '../src/worker/test-risk.ts';
import { blocks, legacyFindingText, reviewFinding, waivedRisk, weakenedTests } from '../src/worker/test-weakening.ts';

const patch = (body: string, file = 'answer.test.ts') =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}`;
const removed = "-test('old', () => {";
const renamedWithLaterEdit = removed + "\n+test('new', () => {\n@@ -12 +12 @@ test('old', () => {\n-assert.equal(x, 1)\n+";
const cases: [string, string, string[]][] = [
  ['removed test', patch(removed), ['Test removed']],
  ['deleted file', patch(removed).replace('+++ b/answer.test.ts', '+++ /dev/null'), ['Test removed']],
  ...['skip', 'only', 'todo'].map((marker): [string, string, string[]] => [marker, patch(`+test.${marker}('slow', fn)`), ['Test skipped or restricted']]),
  ['separate blocks', patch(" test('a', () => {\n-assert(x);\n test('b', () => {\n+assert(y);"), ['Fewer assertions']],
  ['weaker matcher', patch('-expect(x).toEqual(2)\n+expect(x).toBeTruthy()'), ['Weaker assertion']],
  ['timeout with digit separators', patch('-setTimeout(f, 20_000)\n+setTimeout(f, 40000)'), ['Limit widened']],
  ['lower bound', patch('-expect(x).toBeGreaterThan(10)\n+expect(x).toBeGreaterThan(1)'), ['Limit widened']],
  ['inline disable', patch('+// ' + '@ts-ignore', 'src/a.ts'), ['Inline rule disabled']],
  ['eslint config', patch('+"eqeqeq": "off"', 'eslint.config.js'), ['Configuration rule disabled']],
  ['compiler config', patch('+"strict": false', 'tsconfig.json'), ['Configuration rule disabled']],
  ['SwiftLint config', patch(' disabled_rules:\n+  - force_cast', '.swiftlint.yml'), ['Configuration rule disabled']],
  ['test runner config', patch('+passWithNoTests: true', 'vitest.config.ts'), ['Configuration rule disabled']],
  ['lower coverage', patch('-lines: 80\n+lines: 75', 'jest.config.js'), ['Configuration rule disabled']],
  ['longer runner timeout', patch('-timeout: 100\n+timeout: 200', '.mocharc.yml'), ['Configuration rule disabled']],
  ['project script', patch('-"verify": "node --test"', 'package.json'), ['Check script removed']],
  ['fixture', patch('-assert.ok(x)', 'test/fixtures/x.mjs'), []],
  ['expected value', patch('-assert.strictEqual(fn(x, y), 1)\n+assert.strictEqual(fn(x, y), 2)'), ['Expected value changed']],
  ['removed script', patch('-"lint": "eslint ."', 'package.json'), ['Check script removed']],
  ['no-op script', patch('-"test": "node --test"\n+"test": "true"', 'package.json'), ['Check script weakened']],
  ['Swift declaration', patch('-func testAnswer() {', 'AnswerTests.swift'), ['Test removed']],
  ['two Swift Testing functions removed', patch('-@Test\n-func reads() {}\n-@Test\n-func writes() {}', 'My App/AnswerTests.swift')
    .replace('--- a/My App/AnswerTests.swift\n', '--- a/My App/AnswerTests.swift\t\n'), ['Test removed', 'Test removed']],
  ['edited skipped test', patch("-test.skip('old', () => assert.equal(x, 1))\n+test.skip('old', () => assert.equal(x, 2))"), ['Expected value changed']],
  ['Swift skip', patch('+throw XCTSkip("pending")', 'AnswerTests.swift'), ['Test skipped or restricted']],
  ['renamed', patch(removed + "\n+test('new', () => {"), []],
  ['removed while another test is added', patch(removed + '\n-assert.equal(x, 1);') + '\n' +
    patch("+test('new feature', () => {\n+assert.ok(y);", 'new.test.ts'), ['Test removed']],
  ['renamed and weakened', patch(removed + "\n+test('new', () => {\n-expect(x).toEqual(42)\n+expect(x).toBeTruthy()"), ['Weaker assertion']],
  ['renamed across hunks', patch(renamedWithLaterEdit + 'assert.equal(x, 2)'), ['Expected value changed']],
  ['renamed and weakened across hunks', patch(renamedWithLaterEdit + 'assert.ok(x)'), ['Weaker assertion']],
  ['moved', patch(removed + '\n-assert(x);') + '\n' + patch("+" + removed.slice(1) + '\n+assert(x);', 'new.test.ts'), []],
];
for (const [name, input, kinds] of cases) test(name, () => {
  const findings = weakenedTests(input, ['verify']);
  assert.deepEqual(findings.map(f => f.kind), kinds);
  assert.deepEqual(findings, weakenedTests(input, ['verify']));
  assert.equal(findings.some(blocks), kinds.some(kind => !['Expected value changed', 'Inline rule disabled'].includes(kind)));
});

test('a weakened test moved across files has no revert line evidence', () => {
  const findings = weakenedTests(patch(removed + '\n-expect(x).toEqual(42)') + '\n' +
    patch("+" + removed.slice(1) + '\n+expect(x).toBeTruthy()', 'new.test.ts'), []);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'Weaker assertion');
  assert.equal(findings[0].file, 'new.test.ts');
  assert.equal(findings[0].removedLines, undefined);
});

const assertionLoss = () => {
  const [f] = weakenedTests(patch(" test('loads the backup', () => {\n-  assert.equal(saved, true);", 'server/backup.test.js'));
  f.assertionChange = { before: 7, after: 4, dropped: [f.line] };
  f.description = describeAssertionLoss(f);
  return { ...f, blocking: true };
};

test('the fix round gives assertion counts and both ways to clear the finding', () => {
  const f = assertionLoss();
  for (const original of [reviewFinding(f).text, legacyFindingText(f)]) {
    const repair = assertionFixInstructions([f], original);
    assert.match(repair, /server\/backup\.test\.js, the test “loads the backup” had 7 assert calls and now has 4/);
    assert.match(repair, /at least 7 assert calls with meaningful checks/);
    assert.match(repair, /move the dropped checks into a named test in the same file, keep the file's total assert count at least as high as before, and say which test/);
  }
  assert.equal(assertionFixInstructions([f], 'Other blocker'), '');
});

test('review confirms coverage only at a steady file total and a later file edit cancels it', async t => {
  const { repo, git, store, task: created } = await fixture(t);
  const project = { ...await store.getProject('trial'), base: 'main' };
  const file = 'backup.test.js';
  const original = "test('saves the backup', () => {\n  assert(saved);\n  assert(renamed);\n  assert(valid);\n});\n";
  const supporting = "test('restores the backup', () => {\n  assert(restored);\n});\n";
  const deleted = "test('rejects a broken backup', () => {\n  assert(rejected);\n});\n";
  const write = async (source: string) => {
    await writeFile(join(repo, file), source);
    git('add', file); git('commit', '-qm', 'Update backup tests');
  };
  await write(original + supporting + deleted);
  let task: Task = { ...created, base: git('rev-parse', 'HEAD'), worktree: repo };
  git('switch', '-qc', 'task-copy');
  const rewritten = original.replace('  assert(renamed);\n  assert(valid);\n', '');
  const restored = supporting.replace('  assert(restored);', '  assert(restored);\n  assert(renamed);\n  assert(valid);\n  assert(reloaded);');
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  const runs: RunReceipt[] = [];
  t.mock.method(store, 'readRuns', async () => runs);
  let notes: string[] = [], prompt = '';
  const host: Parameters<typeof runReview>[0] = {
    store, save: async (_ctx, update) => (task = update(task)), task: async () => task,
    troubleshootDirectories: async () => [], event: async () => {}, saveRemainingChanges: async () => {},
    agent: async (_ctx, _project, _step, _cwd, extra) => {
      prompt = extra;
      runs.push({ step: 'review', agent: 'claude', model: '', exit: 0 } as RunReceipt);
      return { blocking: [], notes };
    },
  };
  const refresh = async () => { task = { ...task, test_weakening: await testRisks(task, project, ctx.controller.signal) }; };
  const risk = () => task.test_weakening?.find(f => f.kind === 'Fewer assertions');
  const review = () => runReview(host, ctx, project, task, repo, 'review', runs.length);
  await write(rewritten + restored);
  await refresh();
  const key = risk()!.key;
  assert.match(await fittedDiff(host, ctx, project, task, 'review', []), /coverage restored: <exact test name>/);
  assert.match(risk()?.description ?? '', /had 3 assert calls and now has 1/);
  assert.equal((await review())?.findings.length, 2);
  assert.ok(prompt.includes('coverage restored: <exact test name>') && prompt.includes('Dropped assertion lines:\nassert(renamed);\nassert(valid);'));
  assert.equal(risk()?.blocking, true);

  await write(rewritten + restored + '// Keep the restored coverage.\n');
  notes = [`${key} coverage restored: restores the backup`];
  await refresh();
  const confirmed = await review();
  assert.equal(risk()?.blocking, false);
  assert.match(risk()?.coverageRestored ?? '', /restores the backup/);
  assert.deepEqual(confirmed?.findings.map(f => f.text.includes('Test removed')), [true]);
  assert.ok(confirmed?.notes.some(note => note.includes(risk()!.coverageRestored!)));
  await refresh();
  assert.equal((await review())?.reused_from, confirmed?.id);

  await write(rewritten + restored + '// Later edit.\n');
  await refresh();
  assert.equal(risk()?.blocking, true);
  assert.equal(risk()?.coverageRestored, undefined);
  await write(rewritten + supporting);
  await refresh();
  assert.equal((await review())?.findings.length, 2);
  assert.equal(risk()?.blocking, true);
});

test('a waiver keeps its original ID and shows the same assertion finding text', () => {
  const f = assertionLoss(), finding = reviewFinding(f);
  const waiver = 'server/backup.test.js ' + legacyFindingText(f).toLowerCase();
  assert.equal(finding.id, waiver);
  assert.ok(waivedRisk(f, [waiver]));
  assert.match(finding.text, /the test “loads the backup” had 7 assert calls and now has 4\. Removed checks include assert\.equal\(saved, true\)/);
  const event: TaskEvent = { t: '2026-12-14T00:00:00Z', type: 'gate-finished', text: '', data: { gate: 'review', findings: [finding] } };
  assert.ok(reviewDecisionChoices(reviewRounds([event], 'review')[0])[0].effect.includes(finding.text));
});

test('new tests outside configured checks are noted in the changes and result', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main',
    checks: ['npm run test:unit', 'npm run lint'], gates: { tests_full: 'npx jest' } };
  const write = (file: string, text: string) => writeFile(join(f.repo, file), text);
  const wire = (extra = '') => write('package.json', JSON.stringify({
    scripts: { 'test:unit': 'node --test test/a.test.ts' + extra, lint: 'eslint src' },
  }));
  await wire();
  await write('jest.config.js', "export default { testMatch: ['**/*.ui.test.tsx'], testPathIgnorePatterns: ['/src/legacy/'] };\n");
  f.git('add', '.'); f.git('commit', '-qm', 'Configure test suites');
  f.git('switch', '-qc', 'task-copy');
  for (const dir of ['test', 'src/legacy', 'src/__tests__']) await mkdir(join(f.repo, dir), { recursive: true });
  const files = ['test/a.test.ts', 'src/x.ui.test.tsx', 'src/legacy/old.ui.test.tsx', 'src/__tests__/notePurgeClock.test.ts'];
  for (const file of files) await write(file, "test('new coverage', () => assert.ok(true));\n");
  f.git('add', '-N', ...files);

  const task = { ...f.task, worktree: f.repo };
  const scan = () => testRisks(task, project, new AbortController().signal);
  const risks = await scan();
  const unrunKind = 'Test file not run by any check';
  const advice = 'No configured check or test script runs this file. It only ran if someone ran it by hand. Add it to a check script or to the test runner\'s file list.';
  const entries = new Map(risks.map(risk => [risk.file, risk]));
  for (const file of files.slice(0, 2)) assert.equal(entries.get(file)?.kind, 'Test file added', file);
  for (const file of files.slice(2)) {
    assert.equal(entries.get(file)?.kind, unrunKind, file);
    assert.equal(entries.get(file)?.blocking, false, file);
    assert.equal(entries.get(file)?.excused, advice, file);
  }
  const { unrunNote } = await import('../src/worker/verify.ts');
  assert.equal(unrunNote({ ...task, test_weakening: risks }),
    `\n\nNot run by any check:\n\n- \`${files[3]}\`\n- \`${files[2]}\`\n\n${advice}`);

  await wire(' ' + files[3]);
  const rewired = await scan();
  assert.equal(rewired.find(risk => risk.file === files[3])?.kind, 'Test file added');
  assert.deepEqual(rewired.filter(risk => risk.kind === unrunKind).map(risk => risk.file), [files[2]]);

  await wire(` && node --import tsx ${files[3]} ${files[2]}`);
  const direct = await scan();
  assert.equal(direct.find(risk => risk.file === files[3])?.kind, 'Test file added');
  assert.deepEqual(direct.filter(risk => risk.kind === unrunKind).map(risk => risk.file), [files[2]]);

  await write('package.json', JSON.stringify({ scripts: {
    'test:user-data': `run_user_data_test() { node --import tsx --import ./x.cjs "$@"; }; node --test ${files[0]} && run_user_data_test "${files[3]}"`,
  } }));
  const wrapped = await testRisks(task, { ...project, checks: ['npm run test:user-data'] }, new AbortController().signal);
  assert.deepEqual(wrapped.filter(risk => risk.kind === unrunKind).map(risk => risk.file), [files[2]]);

  await write('vitest.local.ts', "export default { test: { include: ['src/**/*.test.ts?(x)'], exclude: ['src/legacy/**'] } };\n");
  const vitest = await testRisks(task, { ...project, gates: {},
    checks: ['node --test --test-concurrency=2 test/*.test.ts && npm exec -- vitest run -c vitest.local.ts | tee test.log'],
  }, new AbortController().signal);
  assert.deepEqual(vitest.filter(risk => risk.kind === unrunKind).map(risk => risk.file), [files[2]]);
});

test('a verified revert excuses only tests and assertions added on its base', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const file = 'reverted.test.ts';
  const path = join(f.repo, file);
  const oldAssertion = '  assert.equal(oldValue, 1);\n';
  const weakAssertion = '  assert.ok(answer);\n';
  const strongAssertion = '  assert.strictEqual(answer, 42);\n';
  const original = "test('old case', () => {\n" + oldAssertion + weakAssertion + '});\n' +
    "\ntest('another case', () => {\n" + strongAssertion + '});\n\n\n\n\n';
  await writeFile(path, original);
  f.git('add', file); f.git('commit', '-qm', 'Add original test');
  const addedCase = "\ntest('new case', () => {\n  assert.equal(newValue, 3);\n" +
    "  // Shared setup\n  assert.equal(newValue, 4);\n});\n";
  await writeFile(path, original.replace(weakAssertion, strongAssertion + '  assert.equal(newValue, 2);\n') + addedCase);
  f.git('add', file); f.git('commit', '-qm', 'Add coverage to revert');
  const reverted = f.git('rev-parse', 'HEAD');
  f.git('switch', '-qc', 'task-copy');
  f.git('revert', '--no-edit', reverted);
  const scan = (plan = 'Revert ' + reverted) => testRisks(
    { ...f.task, worktree: f.repo, plan, files: [file] }, project, new AbortController().signal);
  const assertExcused = async () => {
    const risks = await scan();
    assert.deepEqual(risks.map(finding => finding.kind).sort(), ['Fewer assertions', 'Test removed', 'Weaker assertion']);
    assert.ok(risks.every(finding => !finding.blocking && finding.excused === 'Removed with the reverted change ' + reverted.slice(0, 12) + '.'));
  };

  await assertExcused();
  const splitCase = addedCase.replace('assert.equal(newValue, 3);', 'assert.ok(extra);')
    .replace('  assert.equal(newValue, 4);\n', '');
  await writeFile(path, original + splitCase);
  const headers = (patch: string) => patch.match(/^@@ /gm)?.length;
  assert.equal(headers(f.git('diff', '-U0', reverted, reverted + '^', '--', file)), 2);
  assert.equal(headers(f.git('diff', '-U0', reverted, '--', file)), 3);
  const split = (await scan()).find(finding => finding.line === 'assert.ok(extra);');
  assert.equal(split?.kind, 'Weaker assertion');
  assert.equal(split?.blocking, false);
  const adjacentTest = "  test('adjacent case', () => assert.ok(extra));\n";
  await writeFile(path, original.replace(weakAssertion, weakAssertion + adjacentTest));
  await assertExcused();
  await writeFile(path, original.replace(weakAssertion, '  assert.ok(otherAnswer);\n' + adjacentTest));
  assert.equal((await scan()).find(finding => finding.kind === 'Weaker assertion')?.blocking, true);
  await writeFile(path, '');
  const removedOld = (await scan()).find(finding => finding.kind === 'Test removed' && finding.test === 'old case');
  assert.equal(removedOld?.blocking, true);

  await writeFile(path, original.replace(oldAssertion, ''));
  const mixed = await scan();
  assert.equal(mixed.find(finding => finding.kind === 'Fewer assertions')?.blocking, true);
  assert.equal(mixed.find(finding => finding.kind === 'Weaker assertion')?.blocking, true);
  await writeFile(path, original.replace(weakAssertion, '  assert.ok(otherAnswer);\n'));
  assert.equal((await scan()).find(finding => finding.kind === 'Weaker assertion')?.blocking, true);
  await writeFile(path, original);

  f.git('commit', '--amend', '-qm', 'Restore original coverage');
  await assertExcused();

  const assertBlocking = (risks: Awaited<ReturnType<typeof scan>>) => {
    assert.equal(risks.length, 3);
    assert.ok(risks.every(finding => finding.blocking && !finding.excused));
  };
  assertBlocking(await scan('Update coverage'));
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 1;\n');
  f.git('add', 'answer.js'); f.git('commit', '-qm', 'Edit an unplanned file');
  assertBlocking(await scan());
});

test('a removal must match the plan or the deleted code used by that case', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main', checks: ['npm run verify', 'sh scripts/check.sh'] };
  const write = (file: string, text: string) => writeFile(join(f.repo, file), text);
  for (const dir of ['test', 'scripts', 'src']) await mkdir(join(f.repo, dir));
  const imports = "import { foo } from '../src/a.ts';\nimport { bar } from '../src/b.ts';\n";
  const old = "test('old case', () => assert.equal(foo(), 1));\n";
  const kept = "test('kept case', () => assert.equal(bar(), 2));\n";
  await write('src/a.ts', 'export const foo = () => 1;\n');
  await write('src/b.ts', 'export const bar = () => 2;\n');
  await write('test/a.test.ts', imports + old);
  await write('test/m.test.ts', imports + old + kept);
  await write('scripts/check.sh', 'exit 0\n');
  await write('package.json', JSON.stringify({ scripts: { verify: 'node --test' } }));
  f.git('add', '.'); f.git('commit', '-qm', 'Coverage before retirement');
  f.git('switch', '-qc', 'task-copy');
  await unlink(join(f.repo, 'test/a.test.ts'));
  await write('test/m.test.ts', imports);
  await unlink(join(f.repo, 'scripts/check.sh'));
  await write('package.json', '{}');
  const scan = (plan: string, waived: string[] = []) => testRisks({ ...f.task, worktree: f.repo, plan, review_scope: { review: { waived } } }, project, new AbortController().signal);
  for (const plan of ['Update test/a.test.ts', 'Keep old case; do not remove it']) {
    const risks = await scan(plan);
    assert.ok(risks.find(r => r.file === 'test/a.test.ts')?.blocking);
  }
  assert.equal((await scan('Remove the old case test in test/a.test.ts')).find(r => r.file === 'test/a.test.ts')?.blocking, false);
  await unlink(join(f.repo, 'src/a.ts'));
  const risks = await scan('');
  assert.equal(risks.find(r => r.file === 'test/a.test.ts')?.blocking, false);
  assert.equal(risks.find(r => r.file === 'test/m.test.ts' && r.test === 'old case')?.blocking, false);
  const keptRisk = risks.find(r => r.test === 'kept case')!;
  assert.ok(keptRisk.blocking);
  assert.equal((await scan('', [reviewFinding(keptRisk).id])).find(r => r.key === keptRisk.key)?.blocking, false);
  assert.ok(risks.find(r => r.kind === 'Check script removed' && r.line.includes('verify'))?.blocking);
  assert.ok(risks.find(r => r.kind === 'Check command removed' && r.line.includes('sh scripts/check.sh'))?.blocking);
});

test('a removal list in the approved plan excuses only the tests it names', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const file = 'answer.test.js';
  await writeFile(join(f.repo, file), "test('keep the first answer', () => assert.ok(true));\n" +
    "test('checks the second answer', () => assert.ok(true));\n");
  f.git('add', file); f.git('commit', '-qm', 'Add two answer tests');
  f.git('switch', '-qc', 'task-copy');
  await unlink(join(f.repo, file));
  const heading = '- Tests removed with the feature:';
  const list = `  - \`${file}\`\n\n    - \`keep the first answer\``;
  const both = ['checks the second answer', 'keep the first answer'];
  for (const [plan, expected] of [
    [`${heading}\n${list}\n- \`checks the second answer\``, both.slice(0, 1)],
    [`Tests removed with the feature:\n- \`keep the first answer\``, both.slice(0, 1)],
    [`${heading}\n  - \`${file}\``, both],
    [`${heading}\n  - \`${file}\` (whole file)`, []],
    [`- No tests are removed:\n${list}`, both],
    [`- Update these tests (about 20 lines added, 5 removed):\n${list}`, both],
    [`${heading}\n  - Keep \`${file}\`\n    - \`keep the first answer\``, both],
    [`${heading}\n  - \`different.test.js\`: \`keep the first answer\``, both],
  ] as const) {
    const risks = await testRisks({ ...f.task, worktree: f.repo, plan }, project, new AbortController().signal);
    assert.deepEqual(risks.filter(r => r.file === file && r.blocking).map(r => r.test).sort(), expected, plan);
  }
});

test('a task without a plan excuses a removed test named in its request', async t => {
  const f = await fixture(t, 'Remove answer.test.js.');
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  f.git('switch', '-qc', 'task-copy');
  await unlink(join(f.repo, 'answer.test.js'));
  for (const plan of ['', 'Quick change: no separate plan. Make the smallest change the request asks for; ask with a decision if it is unclear.',
    'Update answer.js.']) {
    const risks = await testRisks({ ...f.task, worktree: f.repo, plan }, project, new AbortController().signal);
    const removed = risks.find(r => r.kind === 'Test removed' && r.file === 'answer.test.js');
    assert.ok(removed);
    assert.equal(removed.blocking, plan === 'Update answer.js.');
    assert.equal(removed.excused, plan === 'Update answer.js.' ? undefined : 'The request names this removal.');
  }
});

test('a planned table deletion and its script cleanup clear all four findings', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const file = 'src/features/sync/googleDriveSync.test.ts';
  await mkdir(join(f.repo, 'src/features/sync'), { recursive: true });
  await writeFile(join(f.repo, file), "assert.equal(typeof sync, 'function');\ntest('syncs files', () => assert.equal(sync(), 1));\n");
  const writeScripts = (scripts: Record<string, string>) => writeFile(join(f.repo, 'package.json'), JSON.stringify({ scripts }, null, 2));
  await writeScripts({ test: 'npm run test:unit && npm run test:google-drive-sync', 'test:google-drive-sync': `node --test ${file}`, 'test:unit': 'node --test' });
  f.git('add', '.'); f.git('commit', '-qm', 'Add Google Drive checks');
  f.git('switch', '-qc', 'task-copy');
  await unlink(join(f.repo, file));
  await writeScripts({ test: 'npm run test:unit', 'test:unit': 'node --test' });
  const plan = '| `src/features/sync/googleDriveSync.test.ts` | Delete |\n' +
    '| `package.json` | Remove the script line and its mention in `test` |\n' +
    '4. Delete the `test:google-drive-sync` line and its mention in the test command.';
  const risks = await testRisks({ ...f.task, worktree: f.repo, plan }, project, new AbortController().signal);
  assert.deepEqual(risks.map(r => r.kind).sort(), ['Check script removed', 'Check script weakened', 'Fewer assertions', 'Test removed']);
  assert.ok(risks.every(r => !r.blocking && r.excused === 'The approved plan names this removal.'));
});

test('test and script cleanup blocks when the plan or command does not match exactly', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const writeScripts = (scripts: Record<string, string>) => writeFile(join(f.repo, 'package.json'), JSON.stringify({ scripts }, null, 2));
  const old = { 'test:old': 'node --test old.js', 'test:extra': 'node --test extra.js' };
  const chain = 'node --test && npm run test:extra';
  const legacy = { 'test:legacy': 'node --test; npm run test:old' };
  await writeScripts({ test: `${chain} && npm run test:old`, ...old, ...legacy });
  f.git('add', 'package.json'); f.git('commit', '-qm', 'Configure checks');
  f.git('switch', '-qc', 'task-copy');
  await unlink(join(f.repo, 'answer.test.js'));
  const scan = (plan: string) => testRisks({ ...f.task, worktree: f.repo, plan }, project, new AbortController().signal);
  const removeOld = 'Delete `test:old`';
  await writeScripts({ test: chain, ...legacy });
  for (const row of ['| sub/answer.test.js | Delete |', '| answer.test.js | Remove two old cases |', '| answer.test.js | Remove (keep for now) |']) {
    assert.ok((await scan(`${row}\n${removeOld}`)).some(r => r.file === 'answer.test.js' && r.blocking), row);
  }
  const plan = '| answer.test.js | Remove (obsolete) |\n' + removeOld;
  const risks = await scan(plan);
  assert.ok(risks.every(r => r.file !== 'answer.test.js' || !r.blocking));
  assert.ok((await scan('Delete `answer.test.js`')).every(r => r.file !== 'answer.test.js' || !r.blocking));
  const removals = risks.filter(r => r.kind === 'Check script removed');
  assert.equal(new Set(removals.map(r => r.key)).size, 2);
  assert.deepEqual(removals.map(r => r.blocking), [false, true]);
  for (const line of ['Delete test:old', 'Delete `test:old-extra`', 'Never delete `test:old`',
    ...['in', 'from', 'of'].map(word => `Delete the mention ${word} \`test:old\``)]) {
    assert.equal((await scan(line)).filter(r => r.kind === 'Check script removed' && r.blocking).length, 2, line);
  }
  for (const scripts of [{ test: 'node --test', ...legacy }, { test: `${chain} || true`, ...legacy },
    { test: '', ...legacy }, { test: chain, ...old, ...legacy }, { test: chain, 'test:legacy': 'node --test' }]) {
    await writeScripts(scripts);
    assert.ok((await scan(plan)).some(r => r.kind === 'Check script weakened' && r.blocking), JSON.stringify(scripts));
  }
  await writeScripts({ ...old, ...legacy });
  assert.ok((await scan('Delete `test`')).some(r => r.kind === 'Check script removed' && r.blocking));
});

test('the plan must name a case of the removed templated declaration by its literal prefix', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const file = join(f.repo, 'loop.test.ts');
  const kept = '// Other tests stay here.\n';
  await writeFile(file, kept + [
    "for (const mode of modes) test('scenario: three word prefix — ' + mode, fn);",
    'for (const mode of modes) test(`scenario: backtick name prefix — ${mode}`, fn);',
    "for (const mode of modes) test('short ' + mode, fn);",
    "test('scenario: exact test name — ', fn);",
  ].join('\n') + '\n');
  f.git('add', 'loop.test.ts'); f.git('commit', '-qm', 'Tests before removal');
  f.git('switch', '-qc', 'task-copy');
  await writeFile(file, kept);
  const blocking = async (plan: string) => (await testRisks({ ...f.task, worktree: f.repo, plan }, project, new AbortController().signal))
    .filter(f => f.blocking).map(f => f.test);
  const names = ['scenario: three word prefix — ', 'scenario: backtick name prefix — ${mode}', 'short ', 'scenario: exact test name — '];
  assert.deepEqual(await blocking(''), names);
  assert.deepEqual(await blocking("Remove 'scenario: three word prefix — stable'"), names.slice(1));
  assert.deepEqual(await blocking("Remove 'scenario: backtick name prefix — stable'"), [names[0], ...names.slice(2)]);
  assert.deepEqual(await blocking("Remove 'scenario: three word prefix — ' + mode"), names.slice(1));
  assert.deepEqual(await blocking('Remove `scenario: backtick name prefix — ${mode}`'), [names[0], ...names.slice(2)]);
  assert.deepEqual(await blocking("Remove 'scenario: three word prefixes — stable', 'short stable' and 'scenario: exact test name — stable'"), names);
  assert.deepEqual(await blocking("Remove 'scenario: three word prefix — stable' from other.test.ts"), names);
});
