import './process-fixture.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { checkOnlyStop, ForemanStore } from '../src/core/index.ts';
import type { Project, Task } from '../src/core/index.ts';
import { repoCheck } from '../src/core/repositories.ts';
import { prepareCopy, inspectPreparation, generatedPairs, generatedInScope, generatedReviewNote, preparationStorage, clearPrepared, PreparationError, preparationErrorLine } from '../src/worker/preparation.ts';

async function fixture(t: any) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-prepare-'))), repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  await writeFile(join(repo, '.gitignore'), 'node_modules/\nPods/\nbuild/\n');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const tree = async (name: string) => {
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', name, '--allow-empty');
    const path = join(root, name); git('worktree', 'add', '-q', '--detach', path); return path;
  };
  const project: Project = { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex', rules: '' };
  return { root, repo, git, tree, project, store };
}

test('preparation installs nested packages, clones a cache hit, and invalidates changed lockfiles', async t => {
  const f = await fixture(t), calls = join(f.root, 'calls');
  await mkdir(join(f.repo, 'client'));
  for (const folder of ['', 'client']) {
    await writeFile(join(f.repo, folder, 'package.json'), '{}');
    await writeFile(join(f.repo, folder, 'package-lock.json'), 'LOCK-A');
  }
  const project = { ...f.project, checks: ['cd client && npm run build'], setup: `mkdir -p node_modules; printf 'root\n' >> '${calls}'`, prepare: { install_command: `mkdir -p node_modules; printf 'nested\n' >> '${calls}'` } };
  const first = await f.tree('first');
  assert.deepEqual((await inspectPreparation(project, first)).packages, ['.', 'client']);
  const prepared = await prepareCopy(f.store, project, first);
  assert.equal(await readFile(calls, 'utf8'), 'root\nnested\n');
  const second = await f.tree('second');
  assert.equal((await prepareCopy(f.store, project, second)).key, prepared.key);
  assert.equal(await readFile(calls, 'utf8'), 'root\nnested\n');
  await writeFile(join(second, 'client/package-lock.json'), 'LOCK-B');
  assert.notEqual((await prepareCopy(f.store, project, second)).key, prepared.key);
  assert.equal(await readFile(calls, 'utf8'), 'root\nnested\nroot\nnested\n');
  assert.ok((await preparationStorage(f.store, project)).bytes > 0);
  await clearPrepared(f.store, project);
  assert.equal((await preparationStorage(f.store, project)).bytes, 0);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('preparation names the task holding the shared project cache', async t => {
  const f = await fixture(t), project = { ...f.project, setup: 'true' };
  await f.store.writeProject(project);
  const owner = await f.store.createTask(project.id, { title: 'First copy', request: '' });
  const waiter = await f.store.createTask(project.id, { title: 'Second copy', request: '' });
  const first = await f.tree('first'), second = await f.tree('second');
  const holding = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), waiting = Promise.withResolvers<string>();
  const active = prepareCopy(f.store, project, first, { taskId: owner.id, slotHeld: true, log: async line => {
    if (line.startsWith('$ cd ')) { holding.resolve(); await release.promise; }
  } });
  await Promise.race([holding.promise, active.then(() => assert.fail('The first copy did not run setup'))]);
  const pending = prepareCopy(f.store, project, second, { taskId: waiter.id, slotHeld: true, log: async line => { waiting.resolve(line); } });
  try {
    assert.equal(await Promise.race([waiting.promise, pending, delay(5000, undefined, { ref: false })]),
      `Waiting for ${owner.id} to finish preparing its copy.`);
  } finally { release.resolve(); await Promise.all([active, pending]); }
});

test('a stray yarn.lock does not trigger package setup or preparation', async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, '.gitignore'), '');
  await writeFile(join(f.repo, 'yarn.lock'), '');
  const tree = await f.tree('first');
  const { suggestion } = await repoCheck(f.repo);
  assert.equal(suggestion.setup, '');
  assert.deepEqual(suggestion.prepare.packages, []);
  assert.deepEqual(suggestion.prepare.generated_from, {});
  const prepared = await prepareCopy(f.store, f.project, tree);
  assert.deepEqual(prepared.packages, []);
  assert.deepEqual(prepared.locks, []);

  await writeFile(join(tree, 'package.json'), '{}');
  await assert.rejects(prepareCopy(f.store, f.project, tree), /node_modules\/ because of yarn\.lock at the top level.*Project settings, Preparation/);
});

test('ignore repair preserves existing .gitignore bytes when appending and rolling back', async t => {
  const f = await fixture(t);
  const previous = Buffer.concat([Buffer.from('/other-output/\n# Existing comment '), Buffer.from([0xff])]);
  await writeFile(join(f.repo, '.gitignore'), previous);
  const tree = await f.tree('repair-ignore');
  const ignoreFile = join(tree, '.gitignore');
  const project = { ...f.project, prepare: { generated: ['nested/output'] } };
  const stop = new Error('Stop after ignore verification');
  const options = { repairIgnoredOutput: ['nested/output/'], log: async () => { throw stop; } };
  await mkdir(join(tree, 'nested'));
  await writeFile(join(tree, 'nested/.gitignore'), '!unrelated/\n');
  await assert.rejects(prepareCopy(f.store, project, tree), error => {
    assert.ok(error instanceof PreparationError);
    assert.deepEqual(error.ignoreFix, { folders: ['nested/output/'], missingFile: false });
    return true;
  });

  await assert.rejects(prepareCopy(f.store, project, tree, options), error => error === stop);
  assert.deepEqual(await readFile(ignoreFile), Buffer.concat([previous, Buffer.from('\n/nested/output/\n')]));

  await writeFile(ignoreFile, previous);
  await writeFile(join(tree, 'nested/.gitignore'), '!output/\n');
  await assert.rejects(prepareCopy(f.store, project, tree), error => {
    assert.ok(error instanceof PreparationError);
    assert.match(error.message, /a nested \.gitignore overrides the root rule for nested\/output\//);
    assert.equal(error.ignoreFix, undefined);
    return true;
  });
  await assert.rejects(prepareCopy(f.store, project, tree, options), /Git still does not ignore nested\/output\//);
  assert.deepEqual(await readFile(ignoreFile), previous);
});

test('CocoaPods restores only rewritten tracked files, preserving task edits, and caches generated output', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'package.json'), '{"dependencies":{"react-native":"1"}}');
  await writeFile(join(f.repo, 'ios/Podfile'), '# Stub');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS-A');
  await writeFile(join(f.repo, 'ios/project.pbxproj'), 'base');
  const first = await f.tree('first');
  await writeFile(join(first, 'ios/project.pbxproj'), 'task edit');
  const project = { ...f.project, prepare: { pod_command: "mkdir -p Pods build/generated; cp Podfile.lock Pods/Manifest.lock; printf rewrite > project.pbxproj; printf generated > build/generated/output" } };
  const result = await prepareCopy(f.store, project, first);
  assert.equal(await readFile(join(first, 'ios/project.pbxproj'), 'utf8'), 'task edit');
  assert.match(await readFile(result.log!, 'utf8'), /Restored tracked file rewritten by CocoaPods: ios\/project.pbxproj/);
  assert.deepEqual(result.generated, ['ios/build/generated']);
  const second = await f.tree('second');
  await prepareCopy(f.store, { ...project }, second);
  assert.equal(await readFile(join(second, 'ios/build/generated/output'), 'utf8'), 'generated');
  assert.equal(await readFile(join(second, 'ios/project.pbxproj'), 'utf8'), 'base');
});

for (const approved of [false, true]) test(approved
  ? 'CocoaPods keeps a rewritten lockfile listed in the approved plan'
  : 'CocoaPods restores a rewritten lockfile until the owner accepts it', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Stub');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS-A');
  await writeFile(join(f.repo, 'ios/project.pbxproj'), 'base');
  const tree = await f.tree('first'), calls = join(f.root, 'calls');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  git('switch', '-qc', 'task');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'commit.gpgsign', 'false');
  const base = git('rev-parse', 'HEAD');
  const project = { ...f.project, prepare: { pod_command: `mkdir -p Pods; printf B >> '${calls}'; printf PODS-B > Podfile.lock; printf rewrite > project.pbxproj; cp Podfile.lock Pods/Manifest.lock` } };
  if (approved) {
    await prepareCopy(f.store, project, tree, { podfileLocks: ['ios/Podfile.lock'] });
    assert.equal(await readFile(join(tree, 'ios/Pods/Manifest.lock'), 'utf8'), 'PODS-B');
  } else {
    await assert.rejects(prepareCopy(f.store, project, tree, { base }), /CocoaPods changed tracked files[^\n]*ios\/Podfile\.lock[\s\S]*Accept CocoaPods lockfile/);
    assert.equal(await readFile(join(tree, 'ios/Podfile.lock'), 'utf8'), 'PODS-A');
    await prepareCopy(f.store, project, tree, { acceptPodfileLock: true });
  }
  assert.equal(git('rev-parse', 'HEAD^'), base);
  assert.equal(git('show', '--format=%s', '--name-only', 'HEAD'), 'Accept CocoaPods Podfile.lock rewritten by pod install\n\nios/Podfile.lock');
  assert.equal(await readFile(join(tree, 'ios/Podfile.lock'), 'utf8'), 'PODS-B');
  assert.equal(await readFile(join(tree, 'ios/project.pbxproj'), 'utf8'), 'base');
  assert.equal(git('status', '--porcelain'), '');
  await prepareCopy(f.store, project, tree);
  assert.equal(await readFile(calls, 'utf8'), approved ? 'B' : 'BB');
});

async function fakeNpm(t: TestContext, root: string) {
  const bin = join(root, 'bin'), calls = join(root, 'args');
  await mkdir(bin);
  await writeFile(join(bin, 'npm'), `#!/bin/sh
echo "$*" >> '${calls}'
if grep -q '^<<<<<<<' package-lock.json; then exit 1; fi
echo updated > package-lock.json
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  return calls;
}

test('changed manifest regenerates and commits only its package and pod lockfiles', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  for (const [path, bytes] of Object.entries({ 'package.json': '{}', 'package-lock.json': 'old', 'ios/Podfile': '# stub', 'ios/Podfile.lock': 'old', 'ios/project.pbxproj': 'original' })) {
    await writeFile(join(f.repo, path), bytes);
  }
  const tree = await f.tree('copy');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  git('switch', '-qc', 'task');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'commit.gpgsign', 'false');
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(tree, 'package.json'), '{"dependencies":{"example":"2"}}');
  git('commit', '-qam', 'Change manifest');

  const calls = await fakeNpm(t, f.root);
  const project = { ...f.project, prepare: { install_command: 'mkdir -p node_modules', pod_command: 'mkdir -p Pods; echo new > Podfile.lock; cp Podfile.lock Pods/Manifest.lock; echo churn > project.pbxproj' } };
  await prepareCopy(f.store, project, tree, { base });
  await prepareCopy(f.store, project, tree, { base });
  assert.equal(await readFile(calls, 'utf8'), 'install --package-lock-only --ignore-scripts --no-audit --no-fund\n');
  assert.equal(git('log', '-2', '--format=%s'), 'Update ios/Podfile.lock from pod install\nUpdate package-lock.json from package.json');
  assert.equal(git('show', 'HEAD:ios/Podfile.lock'), 'new');
  assert.equal(git('show', 'HEAD:package-lock.json'), 'updated');
  assert.equal(git('show', 'HEAD:ios/project.pbxproj'), 'original');
  assert.equal(git('status', '--porcelain'), '');
});

for (const conflicted of [false, true]) test(conflicted
  ? 'preparation regenerates and stages a conflicted package lockfile'
  : 'preparation stages a regenerated package lockfile for the merge commit', async t => {
  const f = await fixture(t);
  const subdir = conflicted ? 'client' : '';
  await mkdir(join(f.repo, subdir), { recursive: true });
  const lock = join(subdir, 'package-lock.json');
  const manifest = join(subdir, 'package.json');
  await writeFile(join(f.repo, manifest), '{}\n');
  await writeFile(join(f.repo, lock), 'base\n');
  const tree = await f.tree('copy'), base = f.git('rev-parse', 'HEAD');
  f.git('config', 'user.name', 'Test');
  f.git('config', 'user.email', 'test@localhost');
  f.git('config', 'commit.gpgsign', 'false');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  await writeFile(join(tree, conflicted ? lock : 'task.txt'), 'task\n');
  git('add', '.'); git('commit', '-qm', 'Task change');
  const head = git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, conflicted ? lock : manifest), conflicted ? 'incoming\n' : '{"dependencies":{"example":"2"}}\n');
  f.git('commit', '-qam', 'Incoming change');
  const incoming = f.git('rev-parse', 'HEAD');
  if (conflicted) {
    assert.throws(() => git('merge', '--no-commit', incoming));
    assert.equal(git('diff', '--name-only', '--diff-filter=U'), lock);
  } else git('merge', '--no-commit', incoming);
  const calls = await fakeNpm(t, f.root);
  const project = { ...f.project, subdir, prepare: { install_command: 'mkdir -p node_modules' } };
  await prepareCopy(f.store, project, tree, conflicted ? {} : { base });
  assert.equal(await readFile(calls, 'utf8'), 'install --package-lock-only --ignore-scripts --no-audit --no-fund\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), incoming);
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), '');
  assert.equal(git('show', ':' + lock), 'updated');
  git('commit', '--no-edit');
  assert.equal(git('rev-parse', 'HEAD^2'), incoming);
  assert.equal(git('show', 'HEAD:' + lock), 'updated');
});

test('Try again retries checks after preparation fails during a merge', () => {
  assert.equal(checkOnlyStop({ state: 'stuck' } as Task, [{
    t: new Date().toISOString(), type: 'stuck', data: {},
    text: 'Could not prepare the copy during the merge: npm could not update package-lock.json.',
  }]), true);
});

test('preparation uses the incoming Podfile.lock and stages its regenerated result without committing the merge', async t => {
  const f = await fixture(t), lock = 'ios/Podfile.lock';
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# stub\n');
  await writeFile(join(f.repo, lock), 'base\n');
  const tree = await f.tree('copy');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  f.git('config', 'user.name', 'Test');
  f.git('config', 'user.email', 'test@localhost');
  f.git('config', 'commit.gpgsign', 'false');
  await writeFile(join(tree, lock), 'task\n');
  git('commit', '-qam', 'Task change');
  const head = git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, lock), 'incoming\n');
  f.git('commit', '-qam', 'Incoming change');
  const incoming = f.git('rev-parse', 'HEAD');
  assert.throws(() => git('merge', '--no-commit', incoming));

  const project = { ...f.project, prepare: {
    pod_command: 'grep -qx incoming Podfile.lock && mkdir -p Pods && echo regenerated > Podfile.lock && cp Podfile.lock Pods/Manifest.lock',
  } };
  await f.store.writeProject(project);
  const task = await f.store.createTask(project.id, { title: 'Prepare conflicted CocoaPods lockfile', request: '' });
  await prepareCopy(f.store, project, tree, { taskId: task.id });
  const snapshot = join(dirname(await f.store.taskFile(task.id)), 'pod-facts.json');
  await assert.rejects(readFile(snapshot, 'utf8'), { code: 'ENOENT' });
  assert.equal(git('show', ':' + lock), 'regenerated');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), incoming);
  assert.equal(git('diff', '--name-only'), '');
});

test('a failed CocoaPods install restores unmerged files and reports the CocoaPods error', async t => {
  const f = await fixture(t), lock = 'ios/Podfile.lock', projectFile = 'ios/project.pbxproj';
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# stub\n');
  for (const file of [lock, projectFile]) await writeFile(join(f.repo, file), 'base\n');
  const tree = await f.tree('copy');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  f.git('config', 'user.name', 'Test');
  f.git('config', 'user.email', 'test@localhost');
  f.git('config', 'commit.gpgsign', 'false');
  for (const file of [lock, projectFile]) {
    await writeFile(join(tree, file), 'task\n');
    await writeFile(join(f.repo, file), 'incoming\n');
  }
  git('commit', '-qam', 'Task change');
  f.git('commit', '-qam', 'Incoming change');
  assert.throws(() => git('merge', '--no-commit', 'main'));
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), `${lock}\n${projectFile}`);
  const snapshot = await readFile(join(tree, projectFile), 'utf8');
  const project = { ...f.project, prepare: {
    pod_command: 'echo rewritten > Podfile.lock; echo rewritten > project.pbxproj; echo "Could not load the local podspec" >&2; exit 1',
  } };
  await assert.rejects(prepareCopy(f.store, project, tree), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /CocoaPods could not update ios\/Podfile\.lock\. Could not load the local podspec/);
    assert.doesNotMatch(error.message, /path .* is unmerged/);
    return true;
  });
  assert.equal(await readFile(join(tree, projectFile), 'utf8'), snapshot);
  assert.equal(await readFile(join(tree, lock), 'utf8'), 'incoming\n');
  assert.equal(git('diff', '--name-only', '--diff-filter=U'), `${lock}\n${projectFile}`);
});

test('a pod pinned by Podfile.lock that upgraded packages no longer accept is updated by name, not left as a failure', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  for (const [path, bytes] of Object.entries({ 'package.json': '{}', 'package-lock.json': 'old', 'ios/Podfile': '# stub', 'ios/Podfile.lock': 'old', 'ios/project.pbxproj': 'original' })) {
    await writeFile(join(f.repo, path), bytes);
  }
  const tree = await f.tree('copy');
  const git = (...args: string[]) => f.git('-C', tree, ...args);
  git('switch', '-qc', 'task');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@localhost');
  git('config', 'commit.gpgsign', 'false');
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(tree, 'package.json'), '{"dependencies":{"example":"2"}}');
  git('commit', '-qam', 'Change manifest');

  const bin = join(f.root, 'bin'), calls = join(f.root, 'args');
  await mkdir(bin);
  await writeFile(join(bin, 'npm'), `#!/bin/sh
echo "$*" >> '${calls}'
echo updated > package-lock.json
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  const project = { ...f.project, prepare: { install_command: 'mkdir -p node_modules', pod_command: `printf '[!] CocoaPods could not find compatible versions for pod "PostHog":\\n  In snapshot (Podfile.lock):\\n    PostHog (= 3.92.7)\\n' >&2; exit 1`, pod_update_command: `mkdir -p Pods; echo new > Podfile.lock; cp Podfile.lock Pods/Manifest.lock; echo churn > project.pbxproj; echo "$@" >> '${calls}.pods'; true` } } as any;
  await prepareCopy(f.store, project, tree, { base });
  await prepareCopy(f.store, project, tree, { base });
  assert.equal(await readFile(calls, 'utf8'), 'install --package-lock-only --ignore-scripts --no-audit --no-fund\n');
  assert.equal(git('log', '-2', '--format=%s'), 'Update ios/Podfile.lock from pod install\nUpdate package-lock.json from package.json');
  assert.equal(git('show', 'HEAD:ios/Podfile.lock'), 'new');
  assert.ok((await readFile(calls + '.pods', 'utf8')).length > 0); // the update command ran after pod install refused
  assert.equal(git('show', 'HEAD:package-lock.json'), 'updated');
  assert.equal(git('show', 'HEAD:ios/project.pbxproj'), 'original');
  assert.equal(git('status', '--porcelain'), '');
});

for (const [manager, lock, args] of [
  ['pnpm', 'pnpm-lock.yaml', 'install --lockfile-only --no-frozen-lockfile --ignore-scripts'],
  ['yarn', 'yarn.lock', 'install --mode=update-lockfile'],
]) {
  test(`${manager} can regenerate its lockfile in CI with scripts disabled`, async t => {
    const f = await fixture(t);
    await writeFile(join(f.repo, 'package.json'), '{}');
    await writeFile(join(f.repo, lock), 'old');
    if (manager === 'yarn') await writeFile(join(f.repo, '.yarnrc.yml'), '');
    const tree = await f.tree('copy');
    const base = f.git('rev-parse', 'HEAD');
    f.git('config', 'user.name', 'Test');
    f.git('config', 'user.email', 'test@localhost');
    f.git('config', 'commit.gpgsign', 'false');
    await writeFile(join(tree, 'package.json'), '{"dependencies":{"example":"2"}}');
    const bin = join(f.root, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, manager), `#!/bin/sh
set -e
test "$CI" = 1
test "$*" = '${args}'
${manager === 'yarn' ? 'test "$YARN_ENABLE_IMMUTABLE_INSTALLS/$YARN_ENABLE_SCRIPTS" = false/false' : ''}
echo updated > '${lock}'
`, { mode: 0o755 });
    const previousPath = process.env.PATH;
    process.env.PATH = bin + ':' + previousPath;
    t.after(() => { process.env.PATH = previousPath; });
    await prepareCopy(f.store, { ...f.project, prepare: { install_command: 'mkdir -p node_modules' } }, tree, { base });
    assert.equal(f.git('-C', tree, 'show', 'HEAD:' + lock), 'updated');
  });
}

test('review scope follows the detected package and pod sources', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  for (const path of ['package.json', 'package-lock.json', 'ios/Podfile', 'ios/Podfile.lock']) await writeFile(join(f.repo, path), '{}');
  const pairs = generatedPairs(f.project, await inspectPreparation(f.project, f.repo));
  const changed = ['package.json', 'package-lock.json', 'ios/Podfile.lock', 'ios/x.pbxproj'];
  assert.deepEqual(generatedInScope(pairs, changed), ['package-lock.json', 'ios/Podfile.lock']);
  assert.match(generatedReviewNote(pairs, changed), /in scope[\s\S]+package-lock.json from package.json[\s\S]+ios\/Podfile.lock from ios\/Podfile \+ package-lock.json/);
  assert.deepEqual(generatedInScope(pairs, ['ios/Podfile.lock']), []);
});

test('CocoaPods saves the rewritten lockfile and logs its diff beside the task log', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Stub');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS-A');
  const tree = await f.tree('first');
  const project = { ...f.project, prepare: { pod_command: 'mkdir -p Pods; printf PODS-B > Podfile.lock; cp Podfile.lock Pods/Manifest.lock' } };
  await f.store.writeProject(project);
  const task = await f.store.createTask(project.id, { title: 'Prepare CocoaPods', request: '' });
  await assert.rejects(prepareCopy(f.store, project, tree, { taskId: task.id }), /CocoaPods changed tracked files/);
  const taskFolder = dirname(await f.store.taskFile(task.id));
  assert.equal(await readFile(join(taskFolder, 'podfile-lock-from-pod-install.lock'), 'utf8'), 'PODS-B');
  assert.match(await readFile(join(taskFolder, 'preparation.log'), 'utf8'), /^-PODS-A$[\s\S]*^\+PODS-B$/m);
  assert.equal(await readFile(join(tree, 'ios/Podfile.lock'), 'utf8'), 'PODS-A');
});

test('validation repairs once, then reports the missing files by name and saves the log', async t => {
  const f = await fixture(t), calls = join(f.root, 'calls');
  await writeFile(join(f.repo, 'package.json'), '{}');
  await writeFile(join(f.repo, 'package-lock.json'), 'LOCK-A');
  const tree = await f.tree('first'), project = { ...f.project, prepare: { install_command: `printf attempt >> '${calls}'` } };
  await assert.rejects(prepareCopy(f.store, project, tree), /This task's copy is missing dependencies in \.[\s\S]*tried to repair this copy once/);
  assert.equal(await readFile(calls, 'utf8'), 'attempt');
  await assert.rejects(prepareCopy(f.store, project, f.repo), /never your own checkout/);
  const fixed = { ...project, prepare: { install_command: `mkdir node_modules; printf fixed >> '${calls}'` } };
  await prepareCopy(f.store, fixed, tree);
  await rm(join(tree, 'node_modules'), { recursive: true });
  await prepareCopy(f.store, fixed, tree);
  assert.equal(await readFile(calls, 'utf8'), 'attemptfixed');
});

test('setup without cached outputs runs once in every task copy', async t => {
  const f = await fixture(t), calls = join(f.root, 'calls');
  const project = { ...f.project, setup: `printf ready >> '${calls}'` };
  const first = await f.tree('first');
  await prepareCopy(f.store, project, first);
  await prepareCopy(f.store, project, first);
  await prepareCopy(f.store, project, await f.tree('second'));
  assert.equal(await readFile(calls, 'utf8'), 'readyready');
});

test('preparation rejects manifest symlinks and tracked output folders before writing', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'private-fixture.txt'), '{"dependencies":{"react-native":"fixture"}}');
  await symlink(join(f.root, 'private-fixture.txt'), join(f.repo, 'package.json'));
  const first = await f.tree('first');
  await assert.rejects(inspectPreparation(f.project, first), /package.json.*symbolic link/);
  await rm(join(first, 'package.json'));
  await assert.rejects(prepareCopy(f.store, { ...f.project, prepare: { generated: ['.'] } }, first, { force: 'pods' }), /never project files/);
  await assert.rejects(prepareCopy(f.store, { ...f.project, prepare: { generated: ['.gitignore'] } }, first, { force: 'pods' }), /tracked project files/);
  assert.equal(await readFile(join(first, '.gitignore'), 'utf8'), 'node_modules/\nPods/\nbuild/\n');
});

const stalePodError = [
  '[!] CocoaPods could not find compatible versions for pod "React-Core-prebuilt":',
  '  In snapshot (Podfile.lock):',
  '    React-Core-prebuilt (0.88.2)',
  'It seems like you have changed the version of the dependency `React-Core-prebuilt` and it differs from the version stored in `Pods/Local Podspecs`.',
].join('\n');

async function stalePodsFixture(t: TestContext, retry: string) {
  const f = await fixture(t), calls = join(f.root, 'calls');
  const lock = Buffer.from('PODS:\n  - React-Core-prebuilt (0.88.2)\n');
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Fixture');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), lock);
  const tree = await f.tree('stale-pods'), pods = join(tree, 'ios/Pods');
  await mkdir(join(pods, 'Local Podspecs'), { recursive: true });
  await writeFile(join(pods, 'Local Podspecs/React-Core-prebuilt.podspec.json'), '{"version":"0.88.1"}');
  await writeFile(join(pods, 'Manifest.lock'), 'PODS:\n  - React-Core-prebuilt (0.88.1)\n');
  await writeFile(join(pods, 'keep'), 'other installed pod files');
  const prepare = {
    pod_command: `
      echo install >> '${calls}'
      if [ -d 'Pods/Local Podspecs' ]; then
        printf '%s\\n' '${stalePodError}' >&2
        exit 1
      fi
      test ! -e Pods/Manifest.lock && test -f Pods/keep || exit 9
      ${retry}`,
    pod_update_command: `echo update >> '${calls}'; exit 1`,
  };
  return { ...f, project: { ...f.project, prepare }, tree, calls, lock };
}

test('CocoaPods reinstalls once after clearing stale local podspecs', async t => {
  const f = await stalePodsFixture(t, 'cp Podfile.lock Pods/Manifest.lock');
  const result = await prepareCopy(f.store, f.project, f.tree);
  const log = await readFile(result.log!, 'utf8');
  assert.equal(log.split('\n').filter(line => line === 'The installed pods were left over from an older version; reinstalling them.').length, 1);
  assert.equal(await readFile(f.calls, 'utf8'), 'install\ninstall\n');
  assert.deepEqual(await readFile(join(f.tree, 'ios/Podfile.lock')), f.lock);
});

test('CocoaPods reports the original stale podspec failure when reinstalling fails', async t => {
  const f = await stalePodsFixture(t, 'echo second-install-error >&2; exit 1');
  await assert.rejects(prepareCopy(f.store, f.project, f.tree), { message: stalePodError });
  assert.equal(await readFile(f.calls, 'utf8'), 'install\ninstall\n');
});

test('CocoaPods restores a lockfile rewritten during stale podspec recovery even when approved', async t => {
  for (const mode of ['plain task', 'owner acceptance', 'dependency change']) await t.test(mode, async t => {
    const f = await stalePodsFixture(t, 'printf rewritten > Podfile.lock; cp Podfile.lock Pods/Manifest.lock');
    const base = f.git('rev-parse', 'HEAD');
    if (mode === 'dependency change') await writeFile(join(f.tree, 'ios/Podfile'), '# Changed by the task');
    // Keep the existing Pods folder so acceptance still exercises stale recovery.
    const options = { base, acceptPodfileLock: mode === 'owner acceptance', force: 'dependencies' as const };
    await assert.rejects(prepareCopy(f.store, f.project, f.tree, options), /This task's ios\/Podfile\.lock does not match its dependencies/);
    assert.deepEqual(await readFile(join(f.tree, 'ios/Podfile.lock')), f.lock);
    assert.equal(await readFile(f.calls, 'utf8'), 'install\ninstall\n');
  });
});

test('CocoaPods retries a spec server outage and keeps gem warnings only in the full log', async t => {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Fixture');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS: []');
  const tree = await f.tree('cdn');
  await f.store.writeProject(f.project);
  const task = await f.store.createTask(f.project.id, { title: 'Retry CocoaPods', request: 'Check CDN retry' });
  const calls = join(f.root, 'pod-cdn-calls');
  const project = { ...f.project, prepare: { pod_command: `
    pod() {
      echo "$*" >> '${calls}'
      echo 'Ignoring ffi because its extensions are not built.' >&2
      echo 'CDN: trunk URL could not be downloaded: Could not resolve host: cdn.cocoapods.org' >&2
      return 1
    }
    pod install` } };
  await assert.rejects(prepareCopy(f.store, project, tree, { taskId: task.id, podRetryMs: 0 }), { message: /^CocoaPods CDN outage:/ });
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'),
    ['install', 'install --repo-update', 'install --repo-update', 'install --repo-update']);
  const prepared = (await f.store.getTask(task.id)).preparation!;
  assert.doesNotMatch(prepared.error!, /Ignoring ffi/);
  assert.match(await readFile(prepared.log, 'utf8'), /Ignoring ffi because its extensions are not built/);
});

test('CocoaPods retries transient install output after restoring the tracked lockfile', async t => {
  for (const [label, output, exit] of [
    ['DNS failure', "fatal: unable to access remote: Could not resolve host: github.com", 1],
    ['source fallback', '[ReactNativeCore] No prebuilt artifacts found, reverting to building from source.', 0],
  ] as const) await t.test(label, async t => {
    const f = await fixture(t), calls = join(f.root, 'calls');
    await mkdir(join(f.repo, 'ios'));
    await writeFile(join(f.repo, 'ios/Podfile'), '# Fixture');
    await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS: []');
    const tree = await f.tree('pods-network');
    const project = { ...f.project, prepare: { pod_command: `
      test "$(cat Podfile.lock)" = 'PODS: []' || exit 9
      echo call >> '${calls}'
      mkdir -p Pods
      if [ "$(wc -l < '${calls}')" -eq 1 ] || [ "${exit}" -ne 0 ]; then
        printf 'wrong lock' > Podfile.lock
        cp Podfile.lock Pods/Manifest.lock
        echo '${output}' >&2
        awk 'BEGIN { for (i = 0; i < 5000; i++) print "ordinary CocoaPods output" }'
        exit ${exit}
      fi
      cp Podfile.lock Pods/Manifest.lock
    ` } };
    const preparation = prepareCopy(f.store, project, tree, { acceptPodfileLock: true, podRetryMs: 0 });
    if (exit) await assert.rejects(preparation, { message: 'The network dropped during pod install. Check the connection and press Try again.' });
    else await preparation;
    assert.equal(await readFile(calls, 'utf8'), exit ? 'call\ncall\ncall\n' : 'call\ncall\n');
    assert.equal(await readFile(join(tree, 'ios/Podfile.lock'), 'utf8'), 'PODS: []');
  });
});

test('the board preparation reason preserves complete lockfile guidance before the manifest detail', () => {
  const guidance = "This task's ios/Podfile.lock does not match its dependencies, so CocoaPods cannot match it. Use Accept CocoaPods lockfile on this task's page to keep and commit the ios/Podfile.lock that pod install wrote. Reinstalling CocoaPods alone will not fix it.";
  const manifest = "This task's ios/Pods/Manifest.lock does not match ios/Podfile.lock.";
  assert.equal(preparationErrorLine(new PreparationError(manifest + '\n' + guidance)), guidance + ' ' + manifest.slice(0, -1));
});
