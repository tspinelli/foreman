import { waitingForBase } from '../src/core/features.ts';
import { createFeature } from '../src/server/features.ts';
import { releaseChecks } from '../src/server/preflight.ts';
import { profileUnavailable } from './process-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath, stat } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ForemanStore, type Task } from '../src/core/index.ts';
import { buildHold } from '../src/worker/build-hold.ts';
import { withHeavy } from '../src/worker/machine.ts';
import { checkSuite } from '../src/worker/suite-check.ts';
import { BlockedLoginRead } from '../src/worker/check-sandbox.ts';
import { heldCommand, stopCommand } from '../src/worker/command.ts';
import { observedCommand } from '../src/worker/release-output.ts';
import { processGroupAlive, subscriptionEnvironment } from '../src/worker/runner.ts';
import { ReleaseManager, type ReleaseState } from '../src/worker/release.ts';
import { noteLines, notesProblems } from '../src/ui/release-notes-file.js';
import { appStoreRelease, releaseOutputStage, releaseProgress } from '../src/worker/release-stages.ts';
import { fixture as serverFixture } from './server-fixture.ts';
import { Jira, adfMarkdown } from '../src/integrations/jira.ts';
import { releaseText } from '../src/integrations/telegram-presentation.ts';

process.env.FOREMAN_WORKER = 'off';

test('release stages follow App Store output and fall back to labelled elapsed estimates', async t => {
  const command = 'cd ios && bundle exec fastlane beta';
  assert.equal(await appStoreRelease(command), true);
  assert.equal(await appStoreRelease('npm run deploy'), false);
  const root = await mkdtemp(join(tmpdir(), 'foreman-release-script-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'release.sh');
  await writeFile(script, '#!/bin/zsh\nbundle exec fastlane beta\n');
  const wrapped = await appStoreRelease(`zsh -lic '$HOME/${relative(homedir(), script)}'`);
  assert.deepEqual(releaseProgress(wrapped).stages.map(stage => stage.name), ['Checks', 'Build', 'Upload', 'Apple processing', 'Out']);
  assert.equal(releaseOutputStage('--- Step: build_app ---'), 1);
  assert.equal(releaseOutputStage('--- Step: upload_to_testflight ---'), 2);
  assert.equal(releaseOutputStage('Waiting for the build to show up in App Store Connect'), 3);
  const since = '2026-01-01T00:00:00.000Z';
  const now = Date.parse(since) + 16 * 60_000;
  const state: ReleaseState = { running: true, since, command_started: since, build: '42', tasks: [], output: 'Uploading Sentry symbols' };
  const estimated = releaseProgress(true, state, now);
  assert.equal(estimated.current_stage, 'Upload');
  assert.equal(estimated.estimated, true);
  assert.equal(estimated.remaining_ms, 17 * 60_000);
  const failure = releaseProgress(false, { ...state, running: false, ok: false, output_stage: 3, finished: new Date(now).toISOString() }, now);
  assert.equal(failure.estimated, false);
  assert.deepEqual(failure.stages.map(stage => stage.state), ['done', 'done', 'done', 'failed', 'not started']);
  assert.equal(releaseProgress(false, { ...state, output: '--- Step: upload_to_testflight ---' }, now).current_stage, 'Upload');
  const deploy = releaseProgress(false, state, now);
  assert.equal(deploy.current_stage, 'Run the release command');
  assert.equal(deploy.estimated, false);
  const at = (minutes: number) => new Date(Date.parse(since) + minutes * 60000).toISOString();
  const done = releaseProgress(true, { ...state, running: false, ok: true, command_started: at(1),
    stage_at: { 1: at(1), 2: at(14), 3: at(18) }, command_finished: at(20), finished: at(21) });
  assert.deepEqual(done.stages.map(step => step.duration_ms), [1, 13, 4, 2, 1].map(minutes => minutes * 60000));
  assert.equal(estimated.stages[2].started, null);
  assert.equal(failure.stages[3].duration_ms, null);
});

async function fixture(t: test.TestContext, buildFile = 'app.pbxproj') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-release-'))), repo = join(root, 'repo'), remote = join(root, 'remote');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, buildFile), buildFile === 'BUILD' ? '1\n' : 'CURRENT_PROJECT_VERSION = 1;\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  git(repo, 'remote', 'add', 'origin', remote); git(repo, 'push', '-qu', 'origin', 'main');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'worktrees'), derived_data_root: join(root, 'DerivedData') } });
  await store.writeProject({ id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex', rules: '', release: 'true' });
  const releases = new ReleaseManager(store, { syncDone: async () => {} } as unknown as Jira);
  t.after(async () => { await releases.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const wait = async () => {
    const end = Date.now() + 30000;
    while (releases.alive && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    assert.equal(releases.alive, false);
    return (await releases.view('trial')).state!;
  };
  return { root, repo, store, releases, git, wait, copy: join(root, 'worktrees', 'trial', '_release') };
}

test('full suites protect saved logins and respect the project opt-out', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const original = { CODEX_HOME: process.env.CODEX_HOME, FOREMAN_CHECK_SANDBOXED: process.env.FOREMAN_CHECK_SANDBOXED };
  process.env.CODEX_HOME = f.root;
  delete process.env.FOREMAN_CHECK_SANDBOXED;
  t.after(() => { for (const [name, value] of Object.entries(original)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  await writeFile(join(f.root, 'auth.json'), 'dummy\n');
  const commit = f.git(f.repo, 'rev-parse', 'HEAD'), signal = AbortSignal.timeout(15000);
  const run = (sandbox?: boolean) => withHeavy(f.store, 'maintenance', 'suite protection', signal, slot =>
    checkSuite(f.store, { ...project, gates: { tests: 'cat "$CODEX_HOME/auth.json" {files}', sandbox } }, commit, slot, signal));
  // Inside another profile macOS refuses this one, which still proves that the suite asked for it.
  if (process.platform === 'darwin') await assert.rejects(run(), profileUnavailable() ? /could not start macOS check protection/ : BlockedLoginRead);
  assert.equal(await run(false), undefined);
});

test('pre-release tests repeat only failed files and remember passes for the exact commit and command', async t => {
  const f = await fixture(t);
  const file = 'syncService.ui.test.ts', other = 'unrelated.test.ts', calls = join(f.root, 'suite-runs');
  const ran = async () => (await readFile(calls, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { config: string; args: string[]; cwd: string });
  const configure = async (mode: string, full?: string) => f.store.writeProject({
    ...await f.store.getProject('trial'), release: 'echo Release command ran.',
    gates: { tests: `./jest --config=${mode} --findRelatedTests {files} --passWithNoTests`, tests_full: full },
  });
  await writeFile(join(f.repo, 'jest'), `#!/usr/bin/env node
const fs = require('node:fs');
const [config, ...args] = process.argv.slice(2);
const repeat = args.includes('--runTestsByPath');
const mode = config.slice('--config='.length);
const calls = ${JSON.stringify(calls)};
const file = ${JSON.stringify(file)};
fs.appendFileSync(calls, JSON.stringify({ config, args, cwd: process.cwd() }) + '\\n');
if (mode === 'flaky') {
  const resume = calls + (repeat ? '-repeat' : '-full');
  const until = Date.now() + 10000;
  while (!fs.existsSync(resume) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (!fs.existsSync(resume)) process.exit(2);
}
if (mode === 'dirty') fs.writeFileSync('test-output', 'left behind');
if (mode === 'empty' && repeat) console.log('No tests found, exiting with code 0');
else if (mode === 'fail' || !repeat && ['flaky', 'skipped', 'missing', 'bail', 'coverage', 'uncovered', 'empty', 'chain'].includes(mode)) {
  if (mode === 'coverage' || mode === 'uncovered') {
    console.log(mode === 'coverage' ? 'Jest: "global" coverage threshold for lines (85%) not met: 84%'
      : 'Jest: Uncovered count for statements (4) exceeds global threshold (3)');
    console.log('x'.repeat(70000));
  }
  console.log('FAIL ' + file);
  console.log('Test Suites: ' + (mode === 'missing' ? '2 failed, 2 total' : mode === 'bail' ? '1 failed, 1 of 240 total'
    : mode === 'skipped' ? '1 failed, 1 skipped, 240 passed, 241 of 242 total'
    : repeat ? '1 failed, 1 total' : '1 failed, 1 passed, 2 total'));
  process.exitCode = 1;
} else console.log('Test Suites: 1 passed, 1 total');
`, { mode: 0o755 });
  for (const name of [file, other]) await writeFile(join(f.repo, name), '');
  await writeFile(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: './jest --config=fail' } }));
  await mkdir(join(f.repo, 'nested'));
  await writeFile(join(f.repo, 'nested', file), '');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'Add suite'); f.git(f.repo, 'push', '-q', 'origin', 'main');
  await configure('flaky');
  await f.releases.start('trial');
  const progress = async (runs: number) => {
    await until(async () => !f.releases.alive || (await ran()).length === runs);
    return (await f.releases.view('trial')).state?.output;
  };
  const fullProgress = await progress(1);
  await writeFile(calls + '-full', '');
  const repeatProgress = await progress(2);
  await writeFile(calls + '-repeat', '');
  const passed = await f.wait();
  assert.equal(passed.ok, true, passed.result ?? 'Release failed');
  assert.equal(fullProgress, 'Running the full test suite');
  assert.equal(repeatProgress, 'Repeating 1 failed test file');
  assert.equal(passed.output, file + ' failed once and passed when repeated.\nRelease command ran.\n');
  const [full, repeat] = await ran();
  assert.deepEqual(full.args, ['--passWithNoTests']);
  assert.deepEqual(repeat, { config: '--config=flaky', args: ['--passWithNoTests', '--runTestsByPath', file], cwd: full.cwd });
  assert.deepEqual(await f.store.listTasks('trial'), []);
  assert.deepEqual((await f.store.getProject('trial')).load_flaky?.map(({ test, task, count }) => ({ test, task, count })),
    [{ test: file, task: '', count: 1 }]);

  const cut = async () => { await f.releases.start('trial'); return f.wait(); };
  assert.match((await cut()).output, /^The full test suite already passed on this commit, so it was not run again\./);
  assert.equal((await ran()).length, 2);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'New commit, same tree'); f.git(f.repo, 'push', '-q', 'origin', 'main');
  assert.equal((await cut()).ok, true);
  assert.equal((await ran()).length, 4);
  await configure('pass');
  assert.equal((await cut()).ok, true);
  assert.equal((await ran()).length, 5);
  await configure('dirty');
  assert.equal((await cut()).ok, true);
  assert.equal((await cut()).ok, true);
  assert.equal((await ran()).length, 7);

  await configure('skipped');
  const skipped = await cut();
  assert.deepEqual([skipped.ok, skipped.output], [true, passed.output]);

  for (const [mode, expectedRuns] of [['fail', 2], ['missing', 1], ['bail', 1], ['coverage', 1], ['uncovered', 1], ['empty', 2], ['chain', 1]] as const) {
    const before = (await ran()).length;
    const command = mode === 'fail' ? 'npm test' : mode === 'chain' ? './jest --config=chain && false' : undefined;
    await configure(mode === 'fail' ? 'pass' : mode, command);
    const state = await cut();
    assert.equal(state.ok, false, mode);
    assert.match(state.result!, /^The full test suite failed before release\..*syncService\.ui\.test\.ts/s);
    const attempts = (await ran()).slice(before);
    assert.equal(attempts.length, expectedRuns, mode);
    if (mode === 'fail') {
      assert.match(state.result!, /Repeating syncService\.ui\.test\.ts did not pass/);
      assert.deepEqual(attempts[1], { config: '--config=fail', args: ['--runTestsByPath', file], cwd: attempts[0].cwd });
    }
  }
  const before = (await ran()).length;
  await configure('pass', 'cd nested && ../jest --config=fail');
  const differentFolder = await cut();
  assert.equal(differentFolder.ok, false);
  assert.match(differentFolder.result!, /^The full test suite failed before release\..*syncService\.ui\.test\.ts/s);
  assert.equal((await ran()).length - before, 1);
  assert.ok((await f.store.listTasks('trial')).some(task => task.title === 'Pre-release tests failed' && task.request.includes(file)));
});

test('pre-release Node retries require a passing test in every repeated file', async t => {
  const f = await fixture(t);
  const calls = join(f.root, 'tap-runs');
  const files = ['empty.test.cjs', 'pass.test.cjs'];
  for (const file of files) {
    await writeFile(join(f.repo, file), `
const test = require('node:test');
const fs = require('node:fs');
const marker = ${JSON.stringify(join(f.root, file + '.seen'))};
const repeat = fs.existsSync(marker);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ file: ${JSON.stringify(file)}, cwd: process.cwd(), repeat }) + '\\n');
if (repeat && ${file.startsWith('empty')}) test.suite('no cases on repeat', () => {});
else test('sync under load', () => {
  if (repeat) return;
  fs.writeFileSync(marker, '');
  throw new Error('Failed on the first run');
});
`);
  }
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'Add Node tests'); f.git(f.repo, 'push', '-q', 'origin', 'main');
  await f.store.saveProject({ gates: { tests: 'node --test {files}', tests_full: 'node --test *.test.cjs' } }, 'trial');
  await f.releases.start('trial');
  const state = await f.wait();
  assert.equal(state.ok, false);
  assert.match(state.result!, /^The full test suite failed before release\. Repeating empty\.test\.cjs did not pass\./);
  const attempts = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { file: string; cwd: string; repeat: boolean });
  assert.deepEqual(attempts.filter(attempt => !attempt.repeat).map(attempt => attempt.file).sort(), files);
  assert.deepEqual(attempts.filter(attempt => attempt.repeat).map(attempt => attempt.file).sort(), files);
  assert.equal(new Set(attempts.map(attempt => attempt.cwd)).size, 1);
  assert.deepEqual((await f.store.getProject('trial')).load_flaky ?? [], []);
});

const repoNotesPath = 'release-notes/builds.json';
const bumpBuild = `printf '%s\\n' "$FOREMAN_BUILD" > BUILD; git commit -qm "Build $FOREMAN_BUILD" -- BUILD`;

async function repoNotesFixture(t: test.TestContext, release = bumpBuild) {
  const f = await fixture(t, 'BUILD');
  await f.store.saveProject({ release, release_notes_file: repoNotesPath }, 'trial');
  return f;
}

test('repo release notes are off by default and only accept a path inside the repo', async t => {
  const f = await fixture(t, 'BUILD');
  await f.store.saveProject({ release: `test -z "\${FOREMAN_RELEASE_NOTES_FILE+x}" && ${bumpBuild}` }, 'trial');
  for (const path of ['../x', '/tmp/x', 'C:/x']) {
    await assert.rejects(f.store.saveProject({ release_notes_file: path }, 'trial'), /Enter the release notes file as a path inside the project/);
  }
  assert.equal((await f.releases.view('trial')).notes_file, undefined);
  await f.releases.start('trial', '- An internal src/app.js change');
  const state = await f.wait();
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  await assert.rejects(stat(join(f.copy, repoNotesPath)), { code: 'ENOENT' });
  await f.store.saveProject({ release_notes_file: repoNotesPath }, 'trial');
  assert.equal((await f.store.saveProject({ release_notes_file: '' }, 'trial')).release_notes_file, undefined);
});

test('repo release notes are staged before the command and added to its version commit when missing', async t => {
  const f = await repoNotesFixture(t, `set -e
test "$FOREMAN_RELEASE_NOTES_FILE" = '${repoNotesPath}'
git diff --cached --name-only -- "$FOREMAN_RELEASE_NOTES_FILE" | grep -Fx "$FOREMAN_RELEASE_NOTES_FILE"
${bumpBuild}`);
  await f.store.saveProject({ keep_local_base: true }, 'trial');
  const base = f.git(f.repo, 'rev-parse', 'main');
  const started = await f.releases.start('trial', '- Find recent changes in Settings');
  const state = await f.wait();
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  const date = new Date(started.since).toLocaleDateString('en-CA');
  const remote = 'origin/main';
  assert.equal(f.git(f.repo, 'rev-list', '--count', `${base}..${remote}`), '1');
  assert.equal(f.git(f.repo, 'show', `${remote}:BUILD`), '2');
  assert.deepEqual(JSON.parse(f.git(f.repo, 'show', `${remote}:${repoNotesPath}`)),
    [{ build: '2', date, notes: ['Find recent changes in Settings.'] }]);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.git(f.repo, 'rev-parse', remote));
  assert.equal(await readFile(join(f.repo, 'BUILD'), 'utf8'), '2\n');
  assert.deepEqual(JSON.parse(await readFile(join(f.repo, repoNotesPath), 'utf8')),
    [{ build: '2', date, notes: ['Find recent changes in Settings.'] }]);
});

test('repo release notes replace the same build and keep a version commit that already has the entry', async t => {
  const f = await repoNotesFixture(t, `set -e
printf '%s\\n' "$FOREMAN_BUILD" > BUILD
git commit -qm "Build $FOREMAN_BUILD" -- BUILD "$FOREMAN_RELEASE_NOTES_FILE"
git rev-parse HEAD > version-commit`);
  const older = { build: '1', date: '2026-01-01', notes: ['First release.'] };
  await mkdir(dirname(join(f.repo, repoNotesPath)), { recursive: true });
  await writeFile(join(f.repo, repoNotesPath), JSON.stringify([{ ...older, build: '2', notes: ['Replace me.'] }, older]));
  f.git(f.repo, 'add', repoNotesPath); f.git(f.repo, 'commit', '-qm', 'Existing notes'); f.git(f.repo, 'push', '-q', 'origin', 'main');
  await f.releases.start('trial', `Changes in this build:
- [HELP-12] Find recent changes
  in Settings (HELP-13). Reports open faster db-0067.
Improved
1. Search keeps your filters HELP-14

The welcome screen is easier to read`);
  const state = await f.wait();
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  const [entry, ...rest] = JSON.parse(f.git(f.repo, 'show', `origin/main:${repoNotesPath}`));
  assert.equal(entry.build, '2');
  assert.deepEqual(entry.notes, ['Find recent changes in Settings.', 'Reports open faster.', 'Search keeps your filters.', 'The welcome screen is easier to read.']);
  assert.deepEqual(rest, [older]);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), (await readFile(join(f.copy, 'version-commit'), 'utf8')).trim());
});

test('repo release notes stop before the command for malformed notes files or an unknown build', async t => {
  const f = await repoNotesFixture(t, `touch command-ran; ${bumpBuild}`);
  const file = join(f.repo, repoNotesPath);
  await mkdir(dirname(file), { recursive: true });
  for (const content of ['not JSON\n', '{"build":"1","date":"2026-01-01","notes":[]}\n', '[]\n']) {
    await writeFile(file, content);
    if (content === '[]\n') f.git(f.repo, 'rm', 'BUILD');
    f.git(f.repo, 'add', repoNotesPath); f.git(f.repo, 'commit', '-qm', 'Change the release inputs'); f.git(f.repo, 'push', '-q', 'origin', 'main');
    await f.releases.start('trial', '- A clear note');
    const state = await f.wait();
    assert.equal(state.ok, false);
    assert.match(state.result!, content === '[]\n' ? /could not read this project's build number/ : /release-notes\/builds\.json in the project is not a list/);
    await assert.rejects(stat(join(f.copy, 'command-ran')), { code: 'ENOENT' });
    assert.equal(await readFile(join(f.copy, repoNotesPath), 'utf8'), content);
    assert.equal(f.git(f.copy, 'rev-parse', 'HEAD'), f.git(f.repo, 'rev-parse', 'origin/main'));
    assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.git(f.repo, 'rev-parse', 'origin/main'));
  }
});

test('repo release notes never create a separate commit when the command makes no version commit', async t => {
  const f = await repoNotesFixture(t, 'true');
  await f.releases.start('trial', '- Find recent changes in Settings');
  const state = await f.wait();
  assert.equal(state.ok, false);
  assert.match(state.result!, /made no version commit.*Nothing was pushed/);
  assert.equal(f.git(f.copy, 'rev-parse', 'HEAD'), f.git(f.repo, 'rev-parse', 'main'));
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), f.git(f.repo, 'rev-parse', 'main'));
});

test('repo release notes warn about paths and code but ignore ordinary word pairs', () => {
  const productNotes = 'Photos load faster on iPhone, iPad, iOS, macOS and iCloud. Reports for eBird and iBird open faster.';
  const country = 'Country/Region section has a clearer title and no longer shows an Under Construction banner.';
  assert.deepEqual(notesProblems(noteLines(`${country} Choose iPhone/iPad and/or Mac. Check Country/Region. ${productNotes}`)), []);
  const warnings = ['Fixed src/ui/app.js.', 'Updated releaseNotes.', 'Updated build_number.', 'Changed app.js.',
    'Updated assets/logo.png.', 'Fixed images/icon.svg.', 'See assets.v2/logo.',
    'See ./x.', 'See ~/y.', 'See /tmp.', 'See a/b/c.', 'See a\\b\\c.'];
  assert.deepEqual(notesProblems(warnings), warnings);
});

test('repo release notes refuse code names at Cut but leave feature builds alone', async t => {
  const f = await repoNotesFixture(t, `test -z "\${FOREMAN_RELEASE_NOTES_FILE+x}" && ${bumpBuild}`);
  const note = 'Fixed src/ui/app.js.';
  const { branch } = await createFeature(f.store, await f.store.getProject('trial'), 'Feature without repo notes');
  await f.releases.start('trial', note, branch);
  await f.wait();
  const state = (await f.releases.view('trial')).feature_state!;
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  await assert.rejects(stat(join(dirname(f.copy), '_feature-release', repoNotesPath)), { code: 'ENOENT' });

  await f.store.saveProject({ release: bumpBuild }, 'trial');
  await f.releases.start('trial', note);
  const base = await f.wait();
  assert.equal(base.ok, true, base.result ?? 'Release failed');
  assert.deepEqual(JSON.parse(await readFile(join(f.copy, repoNotesPath), 'utf8'))[0].notes, [note]);
});

test('release refuses a copy pointing at the owner checkout before resetting it', async t => {
  const f = await fixture(t);
  await mkdir(dirname(f.copy), { recursive: true }); await symlink(f.repo, f.copy);
  await writeFile(join(f.repo, 'app.pbxproj'), 'unsaved owner work\n');
  await f.releases.start('trial'); const state = await f.wait();
  assert.equal(await readFile(join(f.repo, 'app.pbxproj'), 'utf8'), 'unsaved owner work\n');
  assert.equal(state.ok, false);
});

const stalePodsError = '[!] React Native differs from the version stored in `Pods/Local Podspecs`';
const podsRetryNote = 'The installed pods were left over from an older version; reinstalling them and building again.';
const podLock = 'PODS:\n  - React Native (0.88.2)\n';

async function podsReleaseFixture(t: test.TestContext, retry: string, error = stalePodsError) {
  const f = await fixture(t), app = join(f.repo, 'app');
  await mkdir(join(app, 'ios'), { recursive: true });
  await writeFile(join(app, 'CHANGELOG.md'), 'Original changelog\n');
  await writeFile(join(app, 'ios', 'Podfile'), 'platform :ios\n');
  await writeFile(join(app, 'ios', 'Podfile.lock'), podLock);
  f.git(f.repo, 'add', 'app'); f.git(f.repo, 'commit', '-qm', 'Add pod files'); f.git(f.repo, 'push', '-q', 'origin', 'main');
  const release = `set -e
printf '%s|%s\\n' "$FOREMAN_BUILD" "$FOREMAN_RESUME" >> runs
if [ ! -f first-head ]; then
  git rev-parse HEAD > first-head
  cp "$FOREMAN_NOTES" first-notes
  mkdir -p 'ios/Pods/Local Podspecs'
  touch 'ios/Pods/Local Podspecs/old.json' ios/Pods/Manifest.lock ios/Pods/keep.txt
  printf 'Changed lock\\n' > ios/Podfile.lock
  git commit -qam 'Attempted version commit'
  printf 'Changed changelog\\n' >> CHANGELOG.md
  printf '%s\\n' '${error}' >&2
  exit 1
fi
${retry}`;
  const project = { ...await f.store.getProject('trial'), subdir: 'app', release };
  await f.store.writeProject(project);
  return { ...f, project };
}

test('a release retries stale pods from its starting commit with the same build and notes', async t => {
  const f = await podsReleaseFixture(t, `test "$(git rev-parse HEAD)" = "$(cat first-head)"
git diff --exit-code -- CHANGELOG.md ios/Podfile.lock
test ! -e 'ios/Pods/Local Podspecs'
test ! -e ios/Pods/Manifest.lock
test -f ios/Pods/keep.txt
cmp "$FOREMAN_NOTES" first-notes
echo 'Release command succeeded.'`);
  await f.releases.start('trial', 'Check this build.');
  const state = await f.wait(), app = join(f.copy, 'app');
  assert.equal(state.ok, true, `${state.result}\n${state.output}`);
  assert.equal(await readFile(join(app, 'runs'), 'utf8'), '2|\n2|\n');
  assert.equal(await readFile(join(app, 'first-notes'), 'utf8'), 'Check this build.\n');
  assert.deepEqual(await readFile(join(app, 'ios', 'Podfile.lock')), Buffer.from(podLock));
  assert.equal(state.pods_retry, podsRetryNote);
  assert.ok(state.output.includes(`${stalePodsError}\n\n${podsRetryNote}\nRelease command succeeded.`));
});

test('a feature build that still has stale pods stops after two runs with the original error', async t => {
  const f = await podsReleaseFixture(t, `i=0
while [ "$i" -lt 300 ]; do echo 'Retry output'; i=$((i + 1)); done
printf '%s again\\n' '${stalePodsError}' >&2
exit 2`);
  const { branch } = await createFeature(f.store, f.project, 'Pod changes');
  await f.releases.start('trial', '', branch);
  await until(async () => !f.releases.alive);
  const state = (await f.releases.view('trial')).feature_state!;
  assert.equal(state.ok, false);
  assert.equal(state.result, stalePodsError);
  assert.equal(await readFile(join(dirname(f.copy), '_feature-release', 'app', 'runs'), 'utf8'), '2|\n2|\n');
  assert.equal(state.pods_retry, podsRetryNote);
  assert.ok(state.output.includes(podsRetryNote));
});

test('a release with a different error does not retry', async t => {
  const f = await podsReleaseFixture(t, 'exit 2', 'Upload was refused.');
  await f.releases.start('trial');
  const state = await f.wait();
  assert.equal(state.ok, false);
  assert.equal(state.result, 'Upload was refused.');
  assert.equal(await readFile(join(f.copy, 'app', 'runs'), 'utf8'), '2|\n');
  assert.equal(state.pods_retry, undefined);
});

test('storage refuses to delete an unregistered release directory', async t => {
  const f = await fixture(t);
  await mkdir(f.copy, { recursive: true }); await writeFile(join(f.copy, 'keep.txt'), 'owner file');
  await assert.rejects(f.releases.removeCopy('trial'));
  assert.equal(await readFile(join(f.copy, 'keep.txt'), 'utf8'), 'owner file');
});

test('concurrent release starts reserve one slot before reading project files', async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled([f.releases.start('trial'), f.releases.start('trial')]);
  await f.wait();
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
});

test('release notes never overwrite a symlink target outside the data folder', async t => {
  const f = await fixture(t), outside = join(f.root, 'owner-notes.md');
  await writeFile(outside, 'keep these notes');
  await symlink(outside, join(f.store.root, 'projects', 'trial', 'release-notes.md'));
  await f.releases.start('trial', 'release notes'); await f.wait();
  assert.equal(await readFile(outside, 'utf8'), 'keep these notes');
});

test('export paths cannot register or delete a file beside the release copy', async t => {
  const f = await fixture(t), outside = join(f.copy + '-backup', 'owner.zip');
  await mkdir(dirname(outside), { recursive: true }); await writeFile(outside, 'keep this file');
  await f.store.writeProject({ ...await f.store.getProject('trial'), exports: [{ name: 'zip', command: "printf '%s\\n' ../_release-backup/owner.zip", file: 'missing.zip' }] });
  await f.releases.make('trial', 'zip'); await f.wait();
  assert.equal((await f.releases.view('trial')).made?.ok, false);
  // A ledger created by an older version must not authorize deletion outside the copy either.
  await writeFile(join(f.store.root, 'projects', 'trial', 'made-files.json'), JSON.stringify([{ name: 'zip', file: outside, build: '1', at: new Date().toISOString() }]));
  await assert.rejects(f.releases.deleteFile('trial', outside));
  assert.equal(await readFile(outside, 'utf8'), 'keep this file');
});

test('making a shareable file preserves an unpushed version commit', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), exports: [{ name: 'zip', command: ': > app.zip', file: 'app.zip' }] });
  f.git(f.repo, 'worktree', 'add', '-qb', 'foreman/release-trial', f.copy, 'origin/main');
  await writeFile(join(f.copy, 'app.pbxproj'), 'CURRENT_PROJECT_VERSION = 2;\n');
  f.git(f.copy, 'commit', '-qam', 'Build 2');
  const pending = f.git(f.copy, 'rev-parse', 'HEAD');
  await f.releases.make('trial', 'zip'); await f.wait();
  const made = (await f.releases.view('trial')).made!;
  assert.equal(made.ok, true, made.result ?? 'Making the shareable file failed.');
  assert.equal(f.git(f.copy, 'rev-parse', 'HEAD'), pending);
  assert.equal(f.git(f.copy, 'rev-list', '--count', 'origin/main..HEAD'), '1');
});

test('an ordinary exported file can still be made and deleted', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), exports: [{ name: 'zip', command: ': > app.zip', file: 'app.zip' }] });
  await f.releases.make('trial', 'zip'); await f.wait();
  const made = (await f.releases.view('trial')).made!;
  assert.equal(made.ok, true);
  assert.equal((await f.releases.deleteFile('trial', made.file!)).files.length, 0);
  await assert.rejects(readFile(made.file!), /ENOENT/);
});

const delay = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => Promise<any>) {
  for (let i = 0; i < 1000; i++) { const value = await check(); if (value) return value; await delay(10); }
  assert.fail('Command did not update');
}

async function twoProjects(t: test.TestContext) {
  const f = await fixture(t);
  const repo = join(f.root, 'second');
  f.git(f.repo, 'clone', '-q', '-b', 'main', join(f.root, 'remote'), repo);
  const project = await f.store.getProject('trial');
  const waitFor = (file: string) => `while [ ! -f '${join(f.root, file)}' ]; do sleep 0.1; done`;
  await f.store.writeProject({ ...project, name: 'iBird React',
    release: `echo 'Step: build_app'; ${waitFor('upload')}; echo 'Step: upload_to_testflight'; ${waitFor('finish')}; cat "$FOREMAN_NOTES"; sleep 60 </dev/null >/dev/null 2>&1 &` });
  await f.store.writeProject({ ...project, id: 'second', name: 'Second', repo,
    release: `echo deploying; ${waitFor('finish')}; cat "$FOREMAN_NOTES"` });
  return { ...f, allow: (file: string) => writeFile(join(f.root, file), '') };
}

async function twoReleases(t: test.TestContext) {
  const f = await twoProjects(t);
  const first = await f.releases.start('trial', 'First notes');
  await until(async () => first.output_stage === 1 || !first.running);
  assert.equal(first.output_stage, 1, first.result ?? 'The first release did not reach Build');
  return { ...f, first };
}

test('another project passes preflight, queues during Build and completes alongside Upload', async t => {
  const { store, releases, first, allow, wait } = await twoReleases(t);
  const check = async (id: string) => (await releaseChecks(store, releases, id, { trying: { alive: false } })).checks.find(c => c.id === 'building')!;
  assert.equal((await check('trial')).status, 'fail');
  const other = await check('second');
  assert.equal(other.status, 'pass');
  assert.match(other.detail, /automatically.*iBird React/);
  await store.saveProject({ release_checks: ['echo checked > checked'] }, 'second');
  const { deferred } = await releaseChecks(store, releases, 'second', { trying: { alive: false }, cutting: true });
  assert.ok(deferred);
  const second = await releases.start('second', 'Second notes', undefined, false, deferred);
  await until(async () => second.output === 'Waiting for the iBird React build to finish');
  assert.equal(second.pid, undefined);
  await allow('upload');
  await until(async () => second.output.includes('deploying'));
  assert.equal(first.output_stage, 2);
  assert.equal(first.running, true);
  assert.equal(await readFile(join((await store.getProject('second')).repo, 'checked'), 'utf8'), 'checked\n');
  const used = first.disk_used;
  assert.equal(typeof used, 'number');
  assert.notEqual(first.pid, second.pid);
  await assert.rejects(releases.start('trial'), /already/);
  await assert.rejects(releases.make('second', 'zip'), /finish/);
  await allow('finish');
  await wait();
  assert.equal(first.ok, true, first.result ?? 'First release failed');
  assert.equal(first.disk_used, used);
  assert.equal(processGroupAlive(first.pid!), false);
  assert.equal(second.ok, true, second.result ?? 'Second release failed');
  assert.match(first.output, /First notes/);
  assert.equal(second.output, 'deploying\nSecond notes\n');
});

test('Stop cancels a queued cut with project checks and a failed check prevents deployment', async t => {
  const { store, releases, first, allow } = await twoReleases(t);
  await store.saveProject({ release_checks: ['echo check-failed; exit 1'] }, 'second');
  const cut = async () => {
    const { deferred } = await releaseChecks(store, releases, 'second', { trying: { alive: false }, cutting: true });
    assert.ok(deferred);
    const state = await releases.start('second', '', undefined, false, deferred);
    await until(async () => state.output === 'Waiting for the iBird React build to finish');
    return state;
  };
  const cancelled = await cut();
  await releases.stop('second');
  assert.equal(cancelled.running, false);
  assert.match(cancelled.result!, /stopped/);
  assert.equal(first.running, true);
  const retry = await cut();
  await allow('upload');
  await until(async () => !retry.running);
  assert.match(retry.result!, /check-failed/);
  assert.equal(retry.command_started, undefined);
  assert.equal(first.running, true);
});

for (const feature of [false, true]) test(`a ${feature ? 'feature' : 'base'} cut that ends before its command keeps the earlier retry state`, async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'), release: `if [ "$FOREMAN_RESUME" != 1 ]; then ${bump}; exit 1; fi` };
  await f.store.writeProject(project);
  const branch = feature ? (await createFeature(f.store, project, 'Retry')).branch : undefined;
  const land = async (title: string) => (await f.store.createTask('trial', { title, request: '' },
    task => ({ ...task, state: 'done', landed_commit: f.git(f.repo, 'rev-parse', 'HEAD') }))).id;
  const latest = async (releases = f.releases) => {
    await until(async () => !releases.alive);
    const view = await releases.view('trial');
    return (feature ? view.feature_state : view.state)!;
  };
  const failCheck = async () => {
    await f.releases.start('trial', '', branch, false, async () => { throw new Error('check-failed'); });
    assert.equal((await latest()).result, 'check-failed');
  };
  await failCheck();
  const first = await land('Landed after the failed check'), tasks = feature ? [] : [first];
  await f.releases.start('trial', '', branch);
  const failed = await latest();
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.tasks, tasks);
  const copy = feature ? join(dirname(f.copy), '_feature-release') : f.copy, version = f.git(copy, 'rev-parse', 'HEAD');
  const later = await land('Landed after the version commit');

  await failCheck();
  await f.releases.start('trial', '', branch, false, (_, stop) => new Promise((_, reject) => {
    if (stop.aborted) reject(stop.reason); else stop.addEventListener('abort', () => reject(stop.reason));
  }));
  await f.releases.stop('trial');
  assert.match((await latest()).result!, /stopped/);

  const restarted = new ReleaseManager(f.store, {} as Jira); t.after(() => restarted.close());
  await restarted.start('trial', '', branch);
  const state = await latest(restarted);
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  assert.deepEqual(state.tasks, tasks);
  assert.equal(state.commit, version);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/' + (branch ?? 'main')), version);
  assert.equal((await f.store.getTask(first)).build, feature ? undefined : '2');
  assert.equal((await f.store.getTask(later)).build, undefined);
});

test('a recovered Build frees its old slot at Upload after losing the original output reader', async t => {
  const { store, repo, releases, allow } = await twoProjects(t);
  const marker = await store.path('cache', 'release-stages', 'trial');
  const child = heldCommand(observedCommand((await store.getProject('trial')).release!, marker), repo, subscriptionEnvironment());
  const pid = child.pid!, identity = child.identity;
  t.after(async () => { if (processGroupAlive(pid)) await stopCommand(pid); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stdin.end('start\n');
  await until(async () => output.includes('Step: build_app'));
  child.stdout.destroy();
  // The old board is gone, but its command and machine reservation survived.
  await writeFile(await store.path('projects', 'trial', 'release.json'), JSON.stringify({
    pid, identity, running: true, build: '2', since: new Date().toISOString(), output: '', tasks: [],
  }));
  await writeFile(join(process.env.FOREMAN_BUILD_LOCK_DIR!, 'state.json'), JSON.stringify({ pending: [], holders: [{
    id: 'trial', token: 'old', label: 'the iBird React build', kind: 'release', owner: 2147483647, build_pid: pid, build_identity: identity,
  }] }));
  await releases.recover();
  const second = await releases.start('second');
  await until(async () => second.output === 'Waiting for the iBird React build to finish');
  await allow('upload');
  await until(async () => second.output.includes('deploying'));
  assert.equal((await releases.view('trial')).state?.output_stage, 2);
  assert.equal(processGroupAlive(pid), true);
  await releases.stop('trial');
  assert.equal(second.running, true);
});

test('Stop targets one project while both commands are live and after restart', async t => {
  const { store, releases, first, allow } = await twoReleases(t);
  await allow('upload');
  const second = await releases.start('second');
  await until(async () => second.output.includes('deploying'));
  await releases.stop('second');
  assert.match(second.result!, /stopped/);
  assert.equal(releases.alive, true);
  assert.equal(first.running, true);
  const landing = { project: 'second', state: 'landing' } as Task;
  const hold = () => buildHold(store, landing, [landing], [], new Map(), () => {}, () => releases.alive);
  assert.match((await hold())!, /Waiting for all releases/);
  const { checks } = await releaseChecks(store, releases, 'second', { trying: { alive: false } });
  assert.match(checks.find(c => c.id === 'building' && c.status === 'pass')!.detail, /iBird React.*without waiting/);
  const retry = await releases.start('second');
  await until(async () => retry.output.includes('deploying'));
  const recovered = new ReleaseManager(store, {} as Jira);
  await recovered.recover();
  assert.equal(recovered.runningBuild('trial')?.project, 'trial');
  assert.equal(recovered.runningBuild('second')?.project, 'second');
  await recovered.stop('trial');
  assert.equal(recovered.alive, true);
  assert.equal(retry.running, true);
  await assert.rejects(recovered.start('second'), /already/);
  await recovered.stop('second');
  assert.equal(recovered.alive, false);
  await until(async () => !releases.alive);
  assert.equal(await hold(), undefined);
});

test('recovery keeps release and share commands owned, blocks duplicates and permits Stop', async t => {
  const f = await fixture(t);
  for (const make of [false, true]) {
    const runs = join(f.root, make ? 'made-runs' : 'release-runs');
    const command = `echo run >> '${runs}'; sleep 60`;
    await f.store.writeProject({ ...await f.store.getProject('trial'), release: command, exports: [{ name: 'zip', command, file: 'app.zip' }] });
    if (make) await f.releases.make('trial', 'zip'); else await f.releases.start('trial');
    await until(() => readFile(runs, 'utf8').catch(() => ''));
    const recovered = new ReleaseManager(f.store, {} as Jira); t.after(() => recovered.close());
    await assert.rejects(recovered.start('trial'), /already|finish/);
    await assert.rejects(recovered.make('trial', 'zip'), /already|finish/);
    await assert.rejects(recovered.removeCopy('trial'), /already|finish/);
    const view = await recovered.view('trial'), state = make ? view.made! : view.state!;
    assert.equal(state.running, true); assert.match(state.result!, /Still running from before Foreman restarted/);
    assert.ok(state.pid && state.identity);
    const { ownsCommand } = await import('../src/worker/command.ts');
    assert.equal(await ownsCommand(state.pid, 'a-different-start'), false);
    assert.equal((await readFile(runs, 'utf8')).trim(), 'run');
    await recovered.stop('trial'); assert.equal(recovered.alive, false);
    await until(async () => !f.releases.alive);
  }
});

test('release freezes its manifest before fetch, checks ancestry and keeps the manifest on retry', async t => {
  const f = await fixture(t), firstCommit = f.git(f.repo, 'rev-parse', 'HEAD');
  const included = await f.store.createTask('trial', { title: 'Included', request: '', jira_key: 'TEST-1' });
  await f.store.updateTask(included.id, task => ({ ...task, state: 'done', landed_commit: firstCommit }));
  await writeFile(join(f.repo, 'later.txt'), 'later'); f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'Not pushed');
  const absent = await f.store.createTask('trial', { title: 'Absent from remote', request: '' });
  await f.store.updateTask(absent.id, task => ({ ...task, state: 'done', landed_commit: f.git(f.repo, 'rev-parse', 'HEAD') }));
  const original = await f.store.createTask('trial', { title: 'Undone before retry', request: '', jira_key: 'TEST-2' });
  await f.store.updateTask(original.id, task => ({ ...task, state: 'done', landed_commit: firstCommit }));
  const marker = join(f.root, 'retry');
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: `if [ ! -f '${marker}' ]; then touch '${marker}'; exit 1; fi; true` });
  await f.releases.start('trial'); const failed = await f.wait(); assert.equal(failed.ok, false);
  const later = await f.store.createTask('trial', { title: 'Landed after snapshot', request: '' });
  await f.store.updateTask(later.id, task => ({ ...task, state: 'done', landed_commit: firstCommit }));
  await f.store.updateTask(original.id, task => ({ ...task, undone: { by: later.id, commit: firstCommit } }));
  const retry = new ReleaseManager(f.store, { syncDone: async () => { throw new Error('Jira refused the update.'); } } as unknown as Jira); t.after(() => retry.close());
  await retry.start('trial'); await until(async () => !retry.alive);
  assert.deepEqual((await retry.view('trial')).state!.tasks.slice().sort(), [included.id, absent.id, original.id].sort());
  const undone = await f.store.getTask(original.id);
  assert.deepEqual([undone.build, undone.jira_pending], [undefined, undefined]);
  assert.equal((await f.store.getTask(included.id)).build, '1');
  assert.equal((await retry.view('trial')).state!.ok, true);
  assert.match((await retry.view('trial')).state!.result!, /0 Jira tickets updated/);
  assert.match((await retry.view('trial')).state!.result!, /recorded build 1, but Foreman passed 2 as FOREMAN_BUILD/);
  assert.match((await f.store.getTask(included.id)).jira_pending!.reason, /Jira refused/);
  assert.equal((await f.store.getTask(absent.id)).build, undefined);
  assert.equal((await f.store.getTask(later.id)).build, undefined);
});

test('Stop kills a release ignoring TERM after ten seconds and cancels startup', async t => {
  const f = await fixture(t), pidFile = join(f.root, 'pid');
  const { processGroupAlive } = await import('../src/worker/runner.ts');
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: `trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 1; done` });
  await f.releases.start('trial');
  const pid = await until(async () => Number(await readFile(pidFile, 'utf8').catch(() => '')));
  t.after(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} });
  const group = (await f.releases.view('trial')).state!.pid!;
  const start = performance.now(); await f.releases.stop('trial');
  const elapsed = performance.now() - start;
  assert.equal(processGroupAlive(group), false); assert.equal(f.releases.alive, false);
  assert.ok(elapsed >= 9900 && elapsed < 30000);
  assert.match((await f.releases.view('trial')).state!.result!, /stopped/);
  await rm(pidFile);
  const starting = f.releases.start('trial');
  const cancelled = assert.rejects(starting, /stopped/);
  await f.releases.stop('trial'); await cancelled;
  assert.equal(f.releases.alive, false); await assert.rejects(readFile(pidFile), /ENOENT/);
});

const bump = "printf 'CURRENT_PROJECT_VERSION = %s;\\n' \"$FOREMAN_BUILD\" > app.pbxproj && git commit -qam bump";

test('a legacy sent build survives failed cuts and restart as the build number floor', async t => {
  const f = await fixture(t);
  await writeFile(join(f.store.root, 'projects', 'trial', 'release.json'), JSON.stringify({ running: false, since: new Date().toISOString(), build: '235', tasks: [], output: '', ok: true }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: 'exit 1' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const started = await f.releases.start('trial');
    assert.equal(started.sent_build, '235');
    const failed = await f.wait();
    assert.equal(failed.ok, false); assert.equal(failed.build, '236');
    assert.equal((await f.releases.view('trial')).next_build, '236');
  }
  await f.releases.close();
  const recovered = new ReleaseManager(f.store, {} as Jira); t.after(() => recovered.close());
  assert.equal(await recovered.nextBuild('trial'), '236');
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: bump });
  await recovered.start('trial'); await until(async () => !recovered.alive);
  const state = (await recovered.view('trial')).state!;
  assert.equal(state.ok, true); assert.equal(state.build, '236');
  assert.equal(state.sent_build, '236');
  assert.equal(await recovered.nextBuild('trial'), '237');
});

test('a sent build with a rejected push blocks cutting, reserves its number and can be pushed later', async t => {
  const f = await fixture(t), hook = join(f.root, 'remote', 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "remote refuses version commit" >&2\nexit 1\n', { mode: 0o755 });
  await f.store.saveProject({ release: bump + ' && touch waiting.ipa', release_notes_file: repoNotesPath, keep_local_base: true }, 'trial');
  await f.releases.start('trial'); const state = await f.wait();
  assert.equal(state.ok, true);
  assert.equal(state.build, '2');
  assert.ok(state.finished);
  assert.match(state.unpushed!, /Initial push:[\s\S]*remote refuses version commit[\s\S]*Retry:[\s\S]*remote refuses version commit/);
  await assert.rejects(f.releases.start('trial'), /Push it first/);
  assert.equal((await f.releases.view('trial')).next_build, '3');
  await assert.rejects(f.releases.pushNow('trial'), /remote refuses version commit/);
  await stat(join(f.copy, 'waiting.ipa'));
  await assert.rejects(stat(join(f.repo, repoNotesPath)), { code: 'ENOENT' });
  await rm(hook);
  const recovered = new ReleaseManager(f.store, {} as Jira); t.after(() => recovered.close());
  assert.equal(await recovered.nextBuild('trial'), '3');
  const pushed = await recovered.pushNow('trial');
  assert.equal(pushed.unpushed, undefined);
  await assert.rejects(stat(join(f.copy, 'waiting.ipa')), { code: 'ENOENT' });
  assert.equal(f.git(f.repo, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0], pushed.commit);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), pushed.commit);
  assert.match(f.git(f.repo, 'show', 'origin/main:app.pbxproj'), /VERSION = 2/);
});

test('the next successful cut resets to fresh base and uses the recorded sent build as a floor', async t => {
  const f = await fixture(t);
  const announced: string[] = [];
  f.store.changes.on('release', (project, state) => announced.push(`${project}:${state.build}`));
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: bump });
  await f.releases.start('trial'); assert.equal((await f.wait()).ok, true);
  await writeFile(join(f.copy, 'stray.txt'), 'stray');
  f.git(f.copy, 'add', '.'); f.git(f.copy, 'commit', '-qm', 'stray');
  const stray = f.git(f.copy, 'rev-parse', 'HEAD');
  f.git(f.repo, 'pull', '--ff-only');
  // Simulate a base with a stale version while retaining the successful release record.
  await writeFile(join(f.repo, 'app.pbxproj'), 'CURRENT_PROJECT_VERSION = 1;\n');
  await writeFile(join(f.repo, 'new-task.txt'), 'newly accepted work');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'new work'); f.git(f.repo, 'push');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const task = await f.store.createTask('trial', { title: 'New work', request: '' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'done', landed_commit: head }));
  const missing = await f.store.createTask('trial', { title: 'No recorded commit', request: '' });
  const outside = await f.store.createTask('trial', { title: 'Outside release', request: '' });
  await f.store.updateTask(missing.id, task => ({ ...task, state: 'done' }));
  await f.store.updateTask(outside.id, task => ({ ...task, state: 'done', landed_commit: stray }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: `printf '%s' "$FOREMAN_RESUME" > resume.txt; ${bump}` });
  await f.releases.start('trial'); const state = await f.wait();
  assert.equal(state.ok, true); assert.equal(state.build, '3');
  assert.equal(await readFile(join(f.copy, 'resume.txt'), 'utf8'), '');
  assert.equal(f.git(f.copy, 'rev-parse', 'HEAD^'), head);
  assert.throws(() => f.git(f.copy, 'merge-base', '--is-ancestor', stray, 'HEAD'));
  await assert.rejects(readFile(join(f.copy, 'stray.txt')), /ENOENT/);
  assert.equal((await f.store.getTask(task.id)).build, '3');
  await f.releases.close();
  assert.deepEqual(announced, ['trial:2', 'trial:3']);
  const persisted = JSON.parse(await readFile(await f.store.path('projects', 'trial', 'release.json'), 'utf8'));
  assert.deepEqual(persisted.history.map((entry: { build: string }) => entry.build), ['2', '3']);
  assert.deepEqual(state.carried, [task.id]);
  assert.ok(!state.tasks.includes(missing.id));
  assert.deepEqual(state.skipped, [{ id: outside.id, reason: 'not-in-release' }]);
});

test('release rebases its version commit when the base advances during upload', async t => {
  const f = await fixture(t);
  const advance = `git -C '${f.repo}' commit --allow-empty -qm 'landed during upload' && git -C '${f.repo}' push`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), release: `${bump} && ${advance}` });
  await f.releases.start('trial'); const state = await f.wait();
  assert.equal(state.ok, true); assert.equal(state.unpushed, undefined);
  assert.equal(f.git(f.copy, 'log', '-1', '--format=%s', 'HEAD^'), 'landed during upload');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), state.commit); // the owner's clean local base follows the push
  assert.equal(f.git(f.repo, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0], state.commit);
  assert.equal(state.build, '2');
});

test('tester notes use result, check steps and project style, account for tasks and cache a valid draft', async t => {
  const { dir, store, json } = await serverFixture(t);
  const id = 'trial', style = 'Friendly Italian', fake = join(dir, 'tester-notes.mjs');
  await store.writeProject({ id, name: 'Trial', repo: dir, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex', rules: '', release_style: style, model_rules_small: { plan: { agent: 'codex', model: '' } } });
  const visible = await store.createTask(id, { title: 'Fix search', request: '', jira_key: 'TEST-1' });
  const internal = await store.createTask(id, { title: 'Build tools', request: '' });
  const result = 'Search remembers the selected filter.', check = 'Reopen Search and check the filter.';
  await store.updateTask(visible.id, task => ({ ...task, state: 'done', landed_commit: 'abc1234', result, check_steps: [check] }));
  await store.updateTask(internal.id, task => ({ ...task, state: 'done', landed_commit: 'def5678' }));
  const missing = await store.createTask(id, { title: 'Small UI changes', request: '' },
    task => ({ ...task, state: 'done', outcome: 'code' }));
  assert.deepEqual(waitingForBase(await store.listTasks(id)).map(task => task.id).sort(), [visible.id, internal.id].sort());
  const answer = { lines: [{ text: 'Search keeps your filter.', tasks: [visible.id] }], left_out: [{ task: internal.id, why: 'Only the build tools changed.' }] };
  await writeFile(fake, `let prompt = ''; for await (const c of process.stdin) prompt += c;
    if (prompt.includes('${missing.id}')) process.exit(2);
    if (!process.argv.includes('model_reasoning_effort="low"')) process.exit(2);
    if (!${JSON.stringify([style, result, check, "changes users can see or feel", "Leave out tests, refactors", "all Foreman work", "one short sentence per item", "Never include task IDs, ticket keys, file names", "most noticeable changes first", "maximum of six", "return an empty lines array"])}.every(s => prompt.includes(s))) process.exit(2);
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:${JSON.stringify(JSON.stringify(answer))}}}));`);
  await store.writeSettings({ ...await store.readSettings(), worker: { executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const path = `/api/projects/${id}/release/notes`, draft = await json(path, 'POST', {});
  assert.equal(draft.status, 200);
  assert.equal(draft.data.notes, '- Search keeps your filter.');
  assert.deepEqual(draft.data.left_out, [{ id: internal.id, title: internal.title, why: answer.left_out[0].why }]);
  assert.deepEqual((await json(path, 'POST', { fresh: true })).data, draft.data);
  await writeFile(fake, `for await (const c of process.stdin) {}
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'{"lines":[],"left_out":[]}'}}));`);
  const genericDraft = await json(path, 'POST', { fresh: true });
  assert.equal(genericDraft.status, 200);
  assert.equal(genericDraft.data.notes, 'Small fixes and improvements.');
  await writeFile(fake, `for await (const c of process.stdin) {} console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'invalid'}}));`);
  assert.deepEqual((await json(path, 'POST', {})).data, genericDraft.data);
  assert.equal((await json(path, 'POST', { fresh: true })).status, 502);
});

test('feature tester notes cover new visible stories since the last build of that branch', async t => {
  const { dir, store, json } = await serverFixture(t);
  const repo = join(dir, 'repo'), branch = 'feature/search', fake = join(dir, 'feature-notes.mjs');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const commit = (title: string) => {
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', title]);
    return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  };
  const earlier = commit('Earlier story'), tip = commit('First build'), latest = commit('New story');
  await store.writeProject({ id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex', rules: '', model_rules_small: { plan: { agent: 'codex', model: '' } } });
  await writeFile(await store.path('projects', 'trial', 'feature-release.json'), JSON.stringify({
    ok: true, branch: 'feature/settings', tip: latest, history: [{ build: '1', at: '2026-12-01', branch, tip }],
  }));
  const story = (title: string, extra: Partial<Task> = {}) =>
    store.createTask('trial', { title, request: '' }, task => ({ ...task, feature: branch, state: 'done', landed_commit: latest, ...extra }));
  await story('Earlier story', { landed_commit: earlier });
  const visible = await story('Remember search filters', { jira_key: 'TEST-1' }), internal = await story('Update build tools');
  await story('Research search filters', { kind: 'research' });
  await story('Cancelled story', { state: 'cancelled' });
  const line = 'Search remembers your filter when you reopen it.';
  const answer = { lines: [{ text: `[${visible.id}] ${line} [TEST-1]`, tasks: [visible.id] }],
    left_out: [{ task: internal.id, why: 'Only build tools changed.' }] };
  await writeFile(fake, `let prompt = ''; for await (const c of process.stdin) prompt += c;
    const evidence = JSON.parse(prompt.split('Tasks: ').at(-1));
    if (!prompt.includes('Never include task IDs, ticket keys') || prompt.includes('jira_key')) process.exit(2);
    if (JSON.stringify(evidence.map(t => t.id).sort()) !== '${JSON.stringify([visible.id, internal.id].sort())}') process.exit(2);
    console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:${JSON.stringify(JSON.stringify(answer))}}}));`);
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const draft = await json('/api/projects/trial/release/notes', 'POST', { feature: branch });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.equal(draft.data.notes, `- ${line}`);
  assert.deepEqual(draft.data.left_out, [{ id: internal.id, title: internal.title, why: answer.left_out[0].why }]);
});

for (const succeeds of [true, false]) test('release output cleanup after a ' + (succeeds ? 'successful' : 'failed') + ' release', async t => {
  const f = await fixture(t);
  const release = [
    'mkdir -p ios/build ios/fastlane/DerivedData old.xcarchive latest.xcarchive',
    'touch -t 202001010000 old.xcarchive',
    'touch app.ipa app.dSYM.zip',
    succeeds ? 'git commit --allow-empty -qm version' : 'exit 1',
  ].join(' && ');
  await f.store.writeProject({ ...await f.store.getProject('trial'), release });
  await f.releases.start('trial');
  const state = await f.wait();
  assert.equal(state.ok, succeeds); assert.equal(state.cleanup_error, undefined);
  for (const name of ['app.ipa', 'app.dSYM.zip', 'ios/build', 'old.xcarchive', 'latest.xcarchive', 'ios/fastlane/DerivedData']) {
    const exists = await stat(join(f.copy, name)).then(() => true, () => false);
    assert.equal(exists, !succeeds || ['latest.xcarchive', 'ios/fastlane/DerivedData'].includes(name), name);
  }
});


test('feature builds leave the base release alone and Jira resolves only in the base build', async t => {
  const f = await fixture(t);
  const project = { ...await f.store.getProject('trial'),
    jira: { project: 'HELP', start_status: 'In Progress', done_status: 'Resolved', done_assignee: 'owner' },
    release: `test -f story.txt && printf '%s|%s|%s|%s\\n' "$FOREMAN_BRANCH" "$FOREMAN_BUILD" "$FOREMAN_RESUME" "$(git rev-parse HEAD)" && cat "$FOREMAN_NOTES" && if [ "$FOREMAN_RESUME" != 1 ]; then ${bump} && exit 1; fi` };
  await f.store.writeProject(project);
  const { branch } = await createFeature(f.store, project, 'Background Assets');
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  const baseTask = await f.store.createTask('trial', { title: 'Accepted base work', request: '' },
    task => ({ ...task, state: 'done', landed_commit: base }));
  const writes: { path: string; body: any }[] = [];
  const jira = new Jira(f.store, { fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method && init.method !== 'GET') writes.push({ path, body: JSON.parse(String(init.body)) });
    return Response.json(path.endsWith('/transitions') ? { transitions: [
      { id: '1', to: { name: 'In Progress' } }, { id: '2', to: { name: 'Resolved' } },
    ] } : path.endsWith('/comment') ? { comments: [], total: 0 } : { accountId: 'owner' });
  } });
  jira.start(); t.after(() => jira.stop());
  await jira.connect('trial', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' });
  const story = await f.store.createTask('trial', { title: 'Background story', request: '', feature: branch, jira_key: 'HELP-1' });
  await f.store.updateTask(story.id, task => ({ ...task, state: 'queued' }));
  assert.ok((await f.store.transition(story.id, 'start')).ok);
  await jira.idle();
  assert.deepEqual(writes.map(write => write.body), [{ transition: { id: '1' } }]);
  assert.ok((await f.store.transition(story.id, 'check')).ok);
  assert.ok((await f.store.transition(story.id, 'ready')).ok);
  assert.ok((await f.store.transition(story.id, 'accept')).ok);

  const draft = join(f.root, 'story-copy');
  f.git(f.repo, 'worktree', 'add', '--detach', draft, base);
  await writeFile(join(draft, 'story.txt'), 'Feature code.\n');
  f.git(draft, 'add', 'story.txt'); f.git(draft, 'commit', '-qm', 'Story');
  f.git(draft, 'push', '-q', 'origin', 'HEAD:refs/heads/' + branch);
  const storyCommit = f.git(draft, 'rev-parse', 'HEAD');
  await f.store.updateTask(story.id, task => ({ ...task, landed_commit: storyCommit }));
  assert.ok((await f.store.transition(story.id, 'landed')).ok);
  await jira.idle();
  await assert.rejects(jira.syncDone(story.id, '2'), /only for the base build/);

  const releases = new ReleaseManager(f.store, jira);
  t.after(() => releases.close());
  await releases.start('trial', 'Check the background assets.', branch);
  await until(async () => !releases.alive);
  const failed = (await releases.view('trial')).feature_state!;
  const heading = `Feature build: Background Assets (${branch} at ${storyCommit.slice(0, 8)}), not yet in main.`;
  assert.equal(failed.ok, false);
  assert.equal(failed.output, `${branch}|2||${storyCommit}\n${heading}\n\nCheck the background assets.\n`);
  const copy = join(dirname(f.copy), '_feature-release'), version = f.git(copy, 'rev-parse', 'HEAD');
  const hook = join(f.root, 'remote', 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "remote refuses feature version commit" >&2\nexit 1\n', { mode: 0o755 });
  await releases.start('trial', 'Check the background assets.', branch);
  await until(async () => !releases.alive);
  const featureBuild = await releases.view('trial');
  const state = featureBuild.feature_state!;
  assert.equal(state.ok, true, state.result ?? 'Release failed');
  assert.equal(state.build, '2');
  assert.equal(state.output, `${branch}|2|1|${version}\n${heading}\n\nCheck the background assets.\n`);
  assert.equal(state.tip, storyCommit);
  const recorded = JSON.parse(await readFile(await f.store.path('projects', 'trial', 'feature-release.json'), 'utf8'));
  assert.deepEqual(recorded.history.at(-1), { build: '2', at: state.finished, branch, tip: storyCommit });
  assert.deepEqual(state.tickets, ['HELP-1']);
  assert.match(state.unpushed!, /remote refuses feature version commit/);
  assert.equal(state.result, `Feature build 2 of Background Assets (${branch} at ${storyCommit.slice(0, 8)}) went out, but its version commit is not on ${branch} yet. Press Push it now before the next build of this feature. Jira was not updated.`);
  assert.match(releaseText(project.name, state), new RegExp(`<b>Feature build</b>\nBackground Assets at ${storyCommit.slice(0, 8)}`));
  assert.deepEqual(featureBuild.features.map(feature => 'ahead' in feature && { ahead: feature.ahead, behind: feature.behind }), [{ ahead: 1, behind: 0 }]);
  await assert.rejects(releases.start('trial', '', branch), /Push it first/);
  assert.equal(featureBuild.state, undefined);
  assert.deepEqual(featureBuild.waiting.map(task => task.id), [baseTask.id]);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), base);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/' + branch), storyCommit);
  await rm(hook);
  const pushed = await releases.pushNow('trial', branch);
  assert.equal(pushed.unpushed, undefined);
  assert.equal(pushed.result, `Feature build 2 of Background Assets (${branch} at ${storyCommit.slice(0, 8)}) went out. Version commit pushed to ${branch}. Jira was not updated.`);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/' + branch), version);
  assert.equal((await f.store.getTask(story.id)).build, undefined);
  assert.equal(writes.length, 1);

  const finished = f.git(draft, 'commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'Finish Background Assets');
  f.git(draft, 'push', '-q', 'origin', finished + ':refs/heads/main');
  await f.store.createTask('trial', { title: 'Finish Background Assets', request: story.id }, task => ({
    ...task, state: 'done', landed_commit: finished, feature_work: { branch, action: 'finish' },
  }));
  assert.deepEqual(new Set((await releases.view('trial')).waiting.map(task => task.id)), new Set([story.id, baseTask.id]));
  assert.equal(writes.length, 1);
  await f.store.writeProject({ ...project, release: 'test -f story.txt && ' + bump });
  await releases.start('trial');
  await until(async () => !releases.alive);
  const shipped = (await releases.view('trial')).state!;
  assert.equal(shipped.ok, true, shipped.result ?? 'Release failed');
  assert.deepEqual(new Set(shipped.carried), new Set([story.id, baseTask.id]));
  assert.equal((await f.store.getTask(story.id)).build, shipped.build);
  assert.deepEqual(writes.slice(1).map(write => write.path.split('/').at(-1)), ['transitions', 'assignee', 'comment']);
  assert.deepEqual(writes[1].body, { transition: { id: '2' } });
  assert.deepEqual(writes[2].body, { accountId: 'owner' });
  assert.equal(adfMarkdown(writes[3].body.body), 'Resolved in build ' + shipped.build + '.');
  assert.equal(writes[3].body.properties[0].value.internal, true);
  await jira.syncDone(story.id, shipped.build);
  assert.equal(writes.length, 4);
});

test('the next base release uses a higher build number while a feature release is unmerged', async t => {
  const f = await fixture(t), project = { ...await f.store.getProject('trial'), release: bump };
  await f.store.writeProject(project);
  const { branch } = await createFeature(f.store, project, 'Cloud fixes');
  const tip = f.git(f.repo, 'rev-parse', 'HEAD');
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'New base work'); f.git(f.repo, 'push');
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  const [feature] = (await f.releases.view('trial')).features;
  assert.ok('behind' in feature);
  assert.deepEqual([feature.behind, feature.ahead], [1, 0]);

  await f.releases.start('trial', '', branch); await f.wait();
  const featureState = (await f.releases.view('trial')).feature_state!;
  assert.equal(featureState.ok, true, featureState.result ?? 'Release failed');
  assert.equal(featureState.unpushed, undefined);
  assert.equal(featureState.build, '2');
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/' + branch), featureState.commit);
  assert.equal(f.git(f.repo, 'rev-parse', `origin/${branch}^`), tip);
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main'), base);

  await f.releases.close();
  const recovered = new ReleaseManager(f.store, {} as Jira); t.after(() => recovered.close());
  assert.equal(await recovered.nextBuild('trial'), '3');
  await recovered.start('trial'); await until(async () => !recovered.alive);
  const baseState = (await recovered.view('trial')).state!;
  assert.equal(baseState.ok, true, baseState.result ?? 'Release failed');
  assert.equal(baseState.build, '3');
  assert.equal(f.git(f.repo, 'rev-parse', 'origin/main^'), base);
});
