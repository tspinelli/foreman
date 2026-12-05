import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './worker-fixture.ts';
import { testRisks } from '../src/worker/test-risk.ts';
import { blocks, reviewFinding, weakenedTests } from '../src/worker/test-weakening.ts';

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
