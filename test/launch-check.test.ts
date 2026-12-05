import assert from 'node:assert/strict';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { readyReason, transition } from '../src/core/transitions.ts';
import { launchCheckView, taskTry } from '../src/server/features.ts';
import type { TryManager } from '../src/worker/try.ts';
import { appProject, appSource, currentLaunchTree, installEvidence, launchCheckText, newSimulatorRelease, recordLaunchCheck, recordLaunchInstall, releaseTarget } from '../src/worker/launch-check.ts';
import { fixture } from './context-fixture.ts';

const devices = { name: 'Devices', full: "zsh -lic 'npm run ios:local -- --device {device}'" };
const phones = { name: 'Phones', full: 'just device {device}' };
const web = { name: 'Web', full: 'npm start' };

test('launch checks count app source and exclude tests, snapshots, docs and Foreman files', () => {
  for (const file of ['src/features/userData/installationMarker.ts', 'ios/App.swift', 'package.json']) assert.ok(appSource(file), file);
  for (const file of ['test/app.ts', 'src/__tests__/app.ts', 'app.spec.ts', 'app.snap', 'src/__snapshots__/screen.png',
    'Readme.md', 'intro.mdx', 'notes.txt', 'index.rst', 'docs/example.ts', '.foreman/plan.json', 'AGENTS.md', 'CLAUDE.md']) assert.equal(appSource(file), false, file);
});

test('launch checks recognise native targets and find release configurations in commands and npm scripts', async t => {
  const { repo, store } = await fixture(t);
  const project = await store.getProject('trial');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { 'ios:local': 'expo run:ios --configuration ReleaseLocal' } }));
  assert.equal(await appProject({ ...project, try: [web] }, repo), false);
  assert.equal(await appProject({ ...project, try: [devices] }, repo), true);
  assert.equal(await releaseTarget({ ...project, try: [web, devices] }, repo), 'Devices');
  const simulator = { name: 'iPhone', full: 'xcodebuild -sdk iphonesimulator -configuration Release' };
  assert.equal(await appProject({ ...project, try: [simulator] }, repo), true);
  assert.equal(await releaseTarget({ ...project, try: [simulator] }, repo), 'iPhone');
  assert.equal(await releaseTarget({ ...project, try: [phones] }, repo), undefined);
});

test('launch evidence comes from an installed device or a fresh release app on the simulator', () => {
  const phone = { id: 'phone', name: 'Phone' };
  assert.equal(installEvidence({ exit: 0, devices: [{ ...phone, status: 'failed' }] }), false);
  assert.equal(installEvidence({ exit: 1, devices: [{ ...phone, status: 'installed' }] }), true);
  assert.equal(installEvidence({ exit: 0 }, 'unknown'), false);
  assert.equal(installEvidence({ exit: 0 }, 'release'), true);
  const before = { installed: 'release', identity: 'old app' } as const;
  assert.equal(newSimulatorRelease(before, before), undefined);
  assert.equal(newSimulatorRelease(before, { ...before, identity: 'new app' }), 'release');
});

test('Ready launch checks require target selection, install evidence and confirmation for the current tree', async t => {
  const { repo, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), try: [phones, web] };
  await store.writeProject(project);
  let task = await store.createTask(project.id, { title: 'Change startup', request: 'Update the app startup code.' });
  task = await store.updateTask(task.id, task => ({ ...task, state: 'checking', worktree: repo }));
  const host = { save: (_: unknown, update: (current: typeof task) => typeof task) => store.updateTask(task.id, update) };
  const ctx = { controller: new AbortController() };
  await recordLaunchCheck(host, ctx, project, task, ['docs/example.ts'], repo);
  assert.equal((await store.getTask(task.id)).launch_check, undefined);
  await recordLaunchCheck(host, ctx, project, task, ['startup.js'], repo);
  const ready = await store.transition(task.id, 'ready');
  assert.ok(ready.ok);
  assert.equal(ready.task.needs_you_reason, launchCheckText);
  assert.deepEqual(await launchCheckView(store, ready.task), { installed: false, targets: ['Phones'] });
  assert.equal(transition(ready.task, 'accept').ok, false);
  const update = (input: unknown) => taskTry(store, {} as TryManager, task.id, 'launch-check', input);
  await assert.rejects(update({ target: 'Web' }), /device or simulator/);
  await update({ target: 'Phones' });
  await assert.rejects(update({ confirm: true }), /Install the release build/);
  const tree = await currentLaunchTree(ready.task);
  assert.ok(tree);
  await recordLaunchInstall(store, task.id, 'Phones', tree, ctx.controller.signal);
  assert.equal((await store.transition(task.id, 'accept')).ok, false);
  await update({ confirm: true });
  task = await store.getTask(task.id);
  assert.equal(task.needs_you_reason, readyReason);
  assert.equal(transition(task, 'accept', undefined, { launchTree: tree }).ok, true);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  assert.equal((await store.transition(task.id, 'accept')).ok, false);
  assert.deepEqual(await launchCheckView(store, task), { installed: false, targets: [] });
  await unlink(join(repo, 'startup.js'));
  assert.equal((await store.transition(task.id, 'accept')).ok, true);
  await store.updateTask(task.id, task => ({ ...task, state: 'checking', landing: undefined }));
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  task = await store.getTask(task.id);
  await recordLaunchCheck(host, ctx, project, task, ['startup.js'], repo);
  assert.deepEqual((await store.getTask(task.id)).launch_check, { target: 'Phones', files: ['startup.js'] });
});
