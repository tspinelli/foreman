import test from 'node:test';
import assert from 'node:assert/strict';
import { weakenedTests } from '../src/worker/test-weakening.ts';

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
  ['removed script', patch('-"lint": "eslint ."', 'package.json'), ['Check script removed']],
  ['no-op script', patch('-"test": "node --test"\n+"test": "true"', 'package.json'), ['Check script weakened']],
  ['Swift declaration', patch('-func testAnswer() {', 'AnswerTests.swift'), ['Test removed']],
  ['two Swift Testing functions removed', patch('-@Test\n-func reads() {}\n-@Test\n-func writes() {}', 'My App/AnswerTests.swift')
    .replace('--- a/My App/AnswerTests.swift\n', '--- a/My App/AnswerTests.swift\t\n'), ['Test removed', 'Test removed']],
  ['Swift skip', patch('+throw XCTSkip("pending")', 'AnswerTests.swift'), ['Test skipped or restricted']],
  ['renamed', patch(removed + "\n+test('new', () => {"), []],
  ['removed while another test is added', patch(removed + '\n-assert.equal(x, 1);') + '\n' +
    patch("+test('new feature', () => {\n+assert.ok(y);", 'new.test.ts'), ['Test removed']],
  ['renamed and weakened', patch(removed + "\n+test('new', () => {\n-expect(x).toEqual(42)\n+expect(x).toBeTruthy()"), ['Weaker assertion']],
  ['renamed across hunks', patch(renamedWithLaterEdit + 'assert.equal(x, 2)'), []],
  ['renamed and weakened across hunks', patch(renamedWithLaterEdit + 'assert.ok(x)'), ['Weaker assertion']],
  ['moved', patch(removed + '\n-assert(x);') + '\n' + patch("+" + removed.slice(1) + '\n+assert(x);', 'new.test.ts'), []],
];
for (const [name, input, kinds] of cases) test(name, () => {
  const findings = weakenedTests(input);
  assert.deepEqual(findings.map(f => f.kind), kinds);
  assert.deepEqual(findings, weakenedTests(input));
});
