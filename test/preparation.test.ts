import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ForemanStore } from '../src/core/index.ts';
import type { Project } from '../src/core/index.ts';
import { prepareCopy, inspectPreparation, preparationStorage, clearPrepared } from '../src/worker/preparation.ts';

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
    await assert.rejects(prepareCopy(f.store, project, tree), /CocoaPods changed tracked files[^\n]*ios\/Podfile\.lock[\s\S]*Request changes/);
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
