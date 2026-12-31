import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { taskStop } from '../src/ui/page-task-stop.js';
import * as checks from '../src/worker/checks.ts';

const { baseEnvironment, problemLines } = checks;
const logs = ['', '-base', '-rerun'].map(suffix =>
  readFileSync(new URL(`fixtures/db-0024-check${suffix}.log`, import.meta.url), 'utf8'));
const [task, base, rerun] = logs;
const keys = (output: string) => problemLines(output, []);
const setup = "This check cannot pass on the base either: the suite could not reach http://localhost:3001 (49 tests). The project's check needs its API server started.";

const regression = '[desktop] › tests/admin-layout.spec.js › admin workspace responsive layout › /settings renders without scroll traps';
const baselineFlaky = base.replace('  45 skipped', '  1 flaky\n    ' + regression.replace('.spec.js', '.spec.js:87:5') + '\n  45 skipped');
const withRegression = task.replace('  48 failed\n', '  49 failed\n    ' + regression.replace('.spec.js', '.spec.js:117:5') + '\n');

test('db-0024 task and rerun failures were already on the base', () => {
  const known = new Set(keys(base));
  for (const output of [task, rerun]) {
    const added = keys(output).filter(key => !known.has(key));
    assert.equal(added.length, 0, `Unexpected new problem: ${added[0]}`);
  }
  assert.deepEqual(logs.map(output => keys(output).length), [48, 49, 47]);
  assert.ok(keys(task).includes('FAIL [desktop] › tests/admin-layout.spec.js › admin workspace responsive layout › /users renders without scroll traps'));
  assert.ok(logs.flatMap(keys).every(key => /^FAIL \[[^\]]+\] › [^:]+ › /.test(key) && !/\[WebServer\]|flaky|:\d+:\d+/.test(key)));
});

test('a Playwright failure that passed on the base is new', () => {
  assert.match(base, /✓\s+\d+ \[desktop\].*\/settings renders without scroll traps/);
  assert.deepEqual(keys(withRegression).filter(key => !keys(base).includes(key)), ['FAIL ' + regression]);
});

test('db-0126 run 3 confirms only tests that failed twice', () => {
  const history = '[desktop] › tests/history-layout.spec.js:287:1 › actual stuck HTTP read times out and retries without leaving History';
  const help = '[mobile] › tests/help-page.spec.js:27:3 › Help search and Command-K jump to highlighted topics';
  const first = keys('  1 failed\n    ' + history);
  const retry = keys([
    '  3 failed',
    '    [mobile] › tests/database-health.spec.js:20:3 › database health shows skipped checks and refreshes at 390px',
    '    ' + help + ' in light theme',
    '    ' + help + ' in dark theme',
  ].join('\n'));
  assert.equal(retry.length, 3);
  // On the base, replay the old confirmation rule so the case fails on its result.
  const confirm = (problems: string[], baseline: string[] = [], initial = first) =>
    checks.confirmRepeatedProblems?.(initial, initial.filter(line => !baseline.includes(line)), problems, baseline) ?? {
      confirmed: problems.filter(line => !baseline.includes(line)),
      flaky: initial.filter(line => !baseline.includes(line) && !problems.includes(line)),
    };
  assert.deepEqual(confirm(retry), { confirmed: [], flaky: first });
  const repeated = keys('Error: different timeout\n  1 failed\n    ' + history.replace(':287:1', ':290:3'));
  assert.deepEqual(confirm([...retry, ...repeated]), { confirmed: first, flaky: [] });
  const outside = keys('  1 failed\n    ' + history + '\n  1 error was not a part of any test').slice(1);
  assert.deepEqual(confirm([...retry, ...outside]), { confirmed: outside, flaky: first });
  const compiler = keys('src/view.ts:2:3 - error TS2322: Type string is not assignable to number.');
  assert.deepEqual(confirm(compiler, [], keys('src/view.ts:1:3 - error TS2304: Cannot find name.')).confirmed, compiler);
  const crash = keys('Error: runner exited before reporting results');
  assert.deepEqual(confirm(crash), { confirmed: crash, flaky: first });
  const jest = (name: string) => keys('FAIL test/example.test.js\n  ● ' + name);
  assert.deepEqual(confirm(jest('second case'), [], jest('first case')), { confirmed: [], flaky: ['FAIL test/example.test.js › first case'] });
  const jestFailure = jest('first case');
  for (const suiteCrash of [jest('Test suite failed to run'), keys('FAIL test/example.test.ts [ test/example.test.ts ]')]) {
    assert.deepEqual(confirm(suiteCrash, [], jestFailure).confirmed, suiteCrash);
    assert.deepEqual(confirm(jestFailure, [], suiteCrash).confirmed, jestFailure);
    assert.deepEqual(confirm([...retry, ...suiteCrash]).confirmed, suiteCrash);
  }
  const pytestFirst = keys('FAILED tests/test_x.py::test_a - assert 1 == 2');
  const pytestRetry = keys('FAILED tests/test_x.py::test_a - assert 3 == 2');
  assert.notDeepEqual(pytestFirst, pytestRetry);
  assert.deepEqual(confirm(pytestRetry, [], pytestFirst), { confirmed: pytestRetry, flaky: [] });
});

test('process cleanup messages leave non-test diagnostics unchanged', () => {
  const diagnostic = 'example.js:7:2 error Missing return type';
  const task = keys(diagnostic + '\nForeman force-killed /opt/bin/node (process 12345).');
  const base = keys('Foreman stopped node (process 67890).\n' + diagnostic);
  assert.deepEqual(task, ['example.js error Missing return type']);
  assert.deepEqual(task, base);
});

test('a failed Playwright summary also compares interruptions and errors outside tests', () => {
  const known = new Set(keys(base));
  const extra = [
    ['  1 interrupted\n    ' + regression.replace('.spec.js', '.spec.js:117:5'), 'FAIL ' + regression],
    ['  1 error was not a part of any test', 'FAIL errors were not a part of any test'],
    ['  2 errors were not a part of any test, see above for details', 'FAIL errors were not a part of any test'],
  ];
  for (const [summary, key] of extra) {
    const output = base.replace('  45 skipped', summary + '\n  45 skipped');
    assert.deepEqual(keys(output).filter(problem => !known.has(problem)), [key]);
  }
  const [oneError, twoErrors] = extra.slice(1).map(([summary]) => keys(base.replace('  45 skipped', summary + '\n  45 skipped')));
  assert.deepEqual(twoErrors.filter(problem => !oneError.includes(problem)), []);
});

test('a Playwright failure that was flaky on the base is already known', () => {
  // Excuse a base-flaky test only if the task re-run passes or is flaky too, so a hard break stays visible.
  const problems = problemLines(baselineFlaky, []);
  assert.deepEqual(problems, keys(base));
  const interrupted = baselineFlaky.replace('  1 flaky\n', '  1 interrupted\n');
  assert.deepEqual(keys(interrupted).filter(key => !problems.includes(key)), ['FAIL ' + regression]);
  assert.deepEqual(keys(withRegression).filter(key => !problems.includes(key)), ['FAIL ' + regression]);
  assert.ok(!('baseKeys' in checks));
  assert.ok(!('playwrightFlaky' in checks));
});

test('a Playwright base with widespread local connection failures reports the setup issue', () => {
  assert.equal(baseEnvironment(base, 49), setup);
  assert.equal(baseEnvironment(base + '\nError: connect ECONNREFUSED 127.0.0.1:4567\n', 49), setup);
  assert.equal(baseEnvironment(base, 2), undefined);
  const withoutProxy = base.replace(/^\[WebServer\].*\n/gm, '');
  assert.equal(baseEnvironment(withoutProxy, 49), undefined);
  const startup = 'Error: Timed out waiting 60000ms from config.webServer.\n';
  assert.equal(baseEnvironment(startup + withoutProxy, 49),
    "This check cannot pass on the base either: the suite's web server did not start (49 tests). The project's check needs its web server started.");
  assert.equal(baseEnvironment(startup, 5), undefined);
});

test('the base environment message identifies an owner setup stop', () => {
  assert.equal(stuckReason(setup).key, 'check-setup');
  const stop = taskStop({ state: 'stuck' }, undefined, setup);
  assert.equal(stop?.setup, true);
  assert.equal(stop?.reason, setup);
});
