import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { expectedByPlan, picturesOnly, sortFailures, uiFile, updateCommands } from '../src/worker/snapshots.ts';

const header = '  1) [chromium] › tests/home.spec.ts:12:5 › Dashboard › Home screen ────────';
const mismatch = '    Error: expect(page).toHaveScreenshot(expected) failed\n\n      92 pixels (ratio 0.01 of all image pixels) are different.';
const only = [header, mismatch, '  1 failed'].join('\n');
const target = { file: 'tests/home.spec.ts', line: 12, title: 'Dashboard › Home screen', project: 'chromium' };

test('Playwright identifies each failed test by project, declaration location and title', () => {
  assert.deepEqual(sortFailures(only), { runner: 'playwright', snapshots: [target], real: 0, total: 1 });
  for (const heading of ['Screenshot comparison failed:', 'Timed out 5000ms waiting for expect(page).toHaveScreenshot(expected)']) {
    assert.deepEqual(sortFailures(only.replace('expect(page).toHaveScreenshot(expected) failed', heading)).snapshots, [target]);
  }
  const missing = '  2) tests/search.spec.ts:8:1 › Search\n    Error: A snapshot doesn\'t exist at /repo/Search-darwin.png, writing actual.';
  assert.deepEqual(sortFailures([header, mismatch, missing, '  2 failed'].join('\n')), {
    runner: 'playwright', snapshots: [target, { file: 'tests/search.spec.ts', line: 8, title: 'Search', images: ['/repo/Search-darwin.png'] }], real: 0, total: 2,
  });
});

test('Playwright keeps expected PNGs with the failing titles that share a spec', () => {
  const menu = '/repo/tests/home.spec.ts-snapshots/menu-chromium.png';
  const report = [
    header, mismatch, '    Snapshot: home.png', '    Received: /results/home-actual.png',
    '    attachment #1: home-expected.png (image/png) ──', '      tests/home.spec.ts-snapshots/home-chromium.png',
    '  2) [chromium] › tests/home.spec.ts:35:2 › Menu opens', mismatch,
    '    Screenshot name: "menu.png"', '    Expected: ' + menu, '    Diff: /results/menu-diff.png', '  2 failed',
  ].join('\n');
  assert.deepEqual(sortFailures(report).snapshots, [
    { ...target, images: ['home.png', 'tests/home.spec.ts-snapshots/home-chromium.png'] },
    { ...target, title: 'Menu opens', line: 35, images: ['menu.png', menu] },
  ]);
});

test('Playwright text snapshots stay in the fix round even alongside a screenshot mismatch', () => {
  const text = '    Error: expect(received).toMatchSnapshot(expected) failed\n    - Expected - 1\n    + Received + 1';
  const missing = "    Error: A snapshot doesn't exist at /repo/label.txt, writing actual.";
  for (const diagnostic of [text, missing, mismatch + '\n' + text]) {
    const failures = sortFailures([header, diagnostic, '  1 failed'].join('\n'));
    assert.deepEqual(failures.snapshots, [{ ...target, nonImage: true }]);
    assert.equal(failures.real, 0);
    assert.equal(updateCommands('playwright test', failures), undefined);
  }
});

test('Playwright counts real errors even when they share a report or a single test with a screenshot mismatch', () => {
  const real = '    Error: expect(received).toBe(expected) failed';
  const report = [header, mismatch, '  2) tests/home.spec.ts:29:1 › saves', real, '  2 failed'].join('\n');
  assert.deepEqual(sortFailures(report), { runner: 'playwright', snapshots: [target], real: 1, total: 2 });
  for (const output of [
    report, only.replace('1 failed', '2 failed'), only.replace('1 failed', ''),
    only.replace(mismatch, mismatch + '\n' + real), 'TypeError: setup failed\n' + only,
    'src/index.ts(4,1): error TS2322: Type mismatch\n' + only,
    only + '\nsrc/index.ts:4:1 - error TS2322: Type mismatch',
    only + '\nnot ok 1 - another suite', only + '\nTest Suites: 1 failed, 1 total',
    only + '\n  1 error was not a part of any test, see above for details',
    only.replace(mismatch, '    Error: locator.click: Timeout 5000ms exceeded\n      12 | await expect(page).toHaveScreenshot()'),
    only.replace(mismatch, '    Error: expect(page).toHaveScreenshot(expected) failed\n\n    Timeout 5000ms exceeded while waiting for screenshot'),
  ]) {
    const failures = sortFailures(output);
    assert.ok(failures.real > 0);
    assert.equal(updateCommands('playwright test', failures), undefined);
  }
});

test('Jest recognizes snapshot diffs, while its update mode stays unavailable', () => {
  const snapshot = [
    'FAIL tests/menu.test.ts', '  ● Menu › open menu', '    expect(received).toMatchSnapshot()',
    '    Snapshot name: `Menu open menu 1`', '    - Snapshot  - 1', '    + Received  + 1',
    '      at compare (tests/visual-helper.ts:32:10)', '      at Object.<anonymous> (/work/tests/menu.test.ts:16:15)',
    'Tests:       1 failed, 1 total',
  ].join('\n');
  const failures = sortFailures(snapshot);
  assert.deepEqual(failures, { runner: 'jest', snapshots: [{ file: 'tests/menu.test.ts', line: 16, title: 'Menu › open menu' }], real: 0, total: 1 });
  const withoutTestFrame = snapshot.replace('/work/tests/menu.test.ts:16:15', 'tests/another-helper.ts:22:8');
  assert.deepEqual(sortFailures(withoutTestFrame).snapshots, [{ file: 'tests/menu.test.ts', line: 0, title: 'Menu › open menu' }]);
  assert.equal(updateCommands('npm run test:ui', failures), undefined);
  assert.equal(sortFailures(snapshot.replace('toMatchSnapshot', 'toEqual')).real, 1);
  assert.equal(sortFailures('Error: screenshot runner crashed').runner, 'unknown');
});

test('db-0072 just test isolates the Help picture only when earlier groups passed', () => {
  const log = readFileSync(new URL('./fixtures/db-0072.txt', import.meta.url), 'utf8');
  const failures = sortFailures(log);
  assert.ok(picturesOnly(failures));
  assert.deepEqual(failures.snapshots[0].images, ['species-detail.png', 'public/help-images/species-detail.png']);
  assert.deepEqual(updateCommands('just test', failures, '/work', 'just help-screenshots'), { update: 'just help-screenshots', confirm: '' });
  for (const failure of ['Tests: 1 failed, 351 passed', 'not ok 1', '# fail 1', 'ℹ fail 1', 'error: Recipe `lint` failed']) {
    assert.equal(picturesOnly(sortFailures(log.replace(/^Tests:.*$/m, failure))), false, failure);
  }
});

test('a just recipe exit confirms the picture failure without hiding other errors', () => {
  const log = only + '\nerror: Recipe `test` failed on line 42 with exit code 1';
  const commands = (output: string) => updateCommands('just test', sortFailures(output), '/work', 'just help-screenshots');
  assert.deepEqual(commands(log), { update: 'just help-screenshots', confirm: '' });
  assert.equal(commands('error: Recipe `lint` failed with exit code 1\n' + log), undefined);
  assert.equal(commands(log + '\nError: teardown failed'), undefined);
  assert.equal(updateCommands('just test', sortFailures(log)), undefined);
});

test('Playwright filters are exact file regexes with the failing line and project on both commands', () => {
  const failures = sortFailures(only);
  const command = updateCommands('cd client && npm run test:ui', failures, '/work/demo.v1')!;
  const suffix = String.raw`'--project=chromium' --no-deps '--grep=/(?:^| )(?:tests/home\.spec\.ts Dashboard Home screen)$/' '/^/work/demo\.v1/client/tests/home\.spec\.ts$/:12'`;
  assert.deepEqual(command, {
    confirm: 'cd client && npm run test:ui -- ' + suffix,
    update: 'cd client && npm run test:ui -- ' + suffix + ' --update-snapshots',
  });
  for (const base of ['npx playwright test', 'playwright test', 'pnpm run test:ui', 'yarn run test:ui']) {
    assert.equal(updateCommands(base, failures, '/work/demo.v1/client')?.confirm, base + ' ' + suffix);
  }
  for (const base of ['make test', 'cd ../other && playwright test', 'npm run test:ui && true', 'npm run --all']) {
    assert.equal(updateCommands(base, failures), undefined);
  }
  for (const file of ['../other.spec.ts', '/other.spec.ts', '--all', 'x$(pwd).ts', 'all*.ts']) {
    assert.equal(updateCommands('playwright test', { ...failures, snapshots: [{ ...target, file }] }), undefined);
  }
  const mixed = updateCommands('playwright test', { ...failures, total: 2, snapshots: [target, { ...target, project: 'firefox', line: 32 }] })!;
  const [chrome, firefox] = mixed.update.split(' && ');
  assert.match(chrome, /--project=chromium.*:12' --update-snapshots\)$/);
  assert.match(firefox, /--project=firefox.*:32' --update-snapshots\)$/);
  assert.doesNotMatch(chrome, /:32/);
  assert.doesNotMatch(firefox, /:12/);
});

test('UI source changes and planned screenshot names match independently of browser suffixes', () => {
  assert.ok(uiFile('client/widgets/Board.tsx'));
  assert.ok(uiFile('src/ui/page-board.js'));
  assert.ok(uiFile('client/pages/settings.ts'));
  assert.ok(uiFile('styles/dashboard.css'));
  for (const file of ['tests/Board.tsx', 'client/Board.spec.tsx', 'src/api.ts', 'test/e2e/home.spec.ts-snapshots/Home.png']) assert.equal(uiFile(file), false);
  const path = 'tests/home.spec.ts-snapshots/account-settings-1-dark-chromium-darwin.png';
  assert.ok(expectedByPlan('Revise the Home screen', target.title, path));
  assert.ok(expectedByPlan('Update account settings colors', target.title, path));
  assert.equal(expectedByPlan('Change accounts and dashboard colors', target.title, path), false);
});
