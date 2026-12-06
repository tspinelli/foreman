import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acceptRows, changeActionLabel, launchCheckCard, launchWaitingCard } from '../src/ui/page-task-changes.js';
import { esc } from '../src/ui/view-helpers.js';
import type { TryTarget } from '../src/core/types.ts';
import { readyReason, transition } from '../src/core/transitions.ts';
import { launchCheckView, taskTry } from '../src/server/features.ts';
import { StuckOperator } from '../src/server/operator.ts';
import type { TryManager } from '../src/worker/try.ts';
import {
  appProject, appSource, currentLaunchTree, installEvidence, launchCheckText, launchRequiresFullBuild,
  launchTargets, newSimulatorRelease, pickLaunchTarget, recordLaunchCheck, recordLaunchInstall, recordUnknownInstall, releaseTarget,
} from '../src/worker/launch-check.ts';
import { fixture } from './context-fixture.ts';

const devices = { name: 'Devices', full: "zsh -lic 'npm run ios:local -- --device {device}'" };
const phones = { name: 'Phones', full: 'just device {device}' };
const web = { name: 'Web', full: 'npm start' };
const simulator = { name: 'iPhone', full: 'xcodebuild -sdk iphonesimulator -configuration Release', fast: 'npx expo start --dev-client' };

async function readyApp(t: TestContext, targets: TryTarget[] = [simulator]) {
  const setup = await fixture(t);
  const { repo, store } = setup;
  const project = { ...await store.getProject('trial'), try: targets };
  await store.writeProject(project);
  const created = await store.createTask(project.id, { title: 'Change startup', request: 'Update the app startup code.' });
  const task = await store.updateTask(created.id, task => ({ ...task, state: 'ready', worktree: repo, needs_you_reason: readyReason }));
  return { ...setup, project, task };
}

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

test('Accept is never held back by an optional launch check', async t => {
  const { store, task } = await readyApp(t);
  await store.updateTask(task.id, current => ({ ...current, state: 'checking',
    launch_check: { target: simulator.name, files: ['startup.js'] } }));
  const ready = await store.transition(task.id, 'ready');
  assert.ok(ready.ok);
  assert.equal(ready.task.needs_you_reason, readyReason);
  assert.equal(transition(ready.task, 'accept').ok, true);
  const legacy = await store.updateTask(task.id, current => ({ ...current, needs_you_reason: launchCheckText }));
  assert.equal((await launchCheckView(store, legacy)).task.needs_you_reason, readyReason);
  assert.equal((await store.getTask(task.id)).needs_you_reason, readyReason);
  await store.updateTask(task.id, current => ({ ...current, needs_you_reason: launchCheckText }));
  assert.equal((await store.transition(task.id, 'accept')).ok, true);
});

test('Ready launch checks require target selection, install evidence and confirmation for the current tree', async t => {
  const { repo, git, store } = await fixture(t);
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
  assert.equal(ready.task.needs_you_reason, readyReason);
  assert.deepEqual((await launchCheckView(store, ready.task)).launch_check, { installed: false, targets: ['Phones'] });
  assert.equal(transition(ready.task, 'accept').ok, true);
  const update = (input: unknown) => taskTry(store, {} as TryManager, task.id, 'launch-check', input);
  await assert.rejects(update({ target: 'Web' }), /device or simulator/);
  await update({ target: 'Phones' });
  await assert.rejects(update({ confirm: true }), /Install the release build/);
  const tree = await currentLaunchTree(ready.task);
  assert.ok(tree);
  await recordLaunchInstall(store, task.id, 'Phones', tree, ctx.controller.signal, ['Demo iPhone']);
  await update({ confirm: true });
  task = await store.getTask(task.id);
  assert.equal(task.needs_you_reason, readyReason);
  const confirmed = (await launchCheckView(store, task)).launch_check;
  assert.deepEqual(confirmed, { installed: true, targets: [], confirmed: true,
    installed_at: task.launch_check?.installed_at, installed_on: ['Demo iPhone'] });
  assert.match(launchCheckCard(task, confirmed, esc, project), /Installed on Demo iPhone at .+, confirmed\./);
  await recordLaunchInstall(store, task.id, 'Phones', tree, ctx.controller.signal, ['Demo iPad']);
  const reinstalled = await store.getTask(task.id);
  assert.equal(reinstalled.launch_check?.confirmed_at, undefined);
  assert.deepEqual(reinstalled.launch_check?.installed_on, ['Demo iPad']);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  git('add', 'startup.js');
  git('commit', '-qm', 'Change startup code');
  const reopened = await launchCheckView(store, task);
  assert.equal(reopened.task.needs_you_reason, readyReason);
  assert.deepEqual(reopened.launch_check, { installed: false, targets: [], outdated: true });
  assert.match(launchCheckCard(task, reopened.launch_check, esc, project), /last install from this page was older code. Install again/);
  assert.equal((await store.transition(task.id, 'accept')).ok, true);
  await store.updateTask(task.id, task => ({ ...task, state: 'checking', landing: undefined }));
  task = await store.getTask(task.id);
  await recordLaunchCheck(host, ctx, project, task, ['startup.js'], repo);
  assert.deepEqual((await store.getTask(task.id)).launch_check, { target: 'Phones', files: ['startup.js'] });
});

test('an installed card without a target or project preference skips target discovery', async t => {
  const { store, project, task } = await readyApp(t);
  const tree = await currentLaunchTree(task);
  assert.ok(tree);
  t.mock.method(store, 'getProject', async () => ({
    ...project, get try() { return assert.fail('The installed card looked up Try it targets'); },
  }));
  const view = await launchCheckView(store, { ...task, launch_check: { files: ['startup.js'], installed_tree: tree } });
  assert.deepEqual(view.launch_check, { installed: true, targets: [] });
});

test('the launch target requires a full build until the current tree is confirmed', async t => {
  const { repo, task } = await readyApp(t);
  task.launch_check = { target: simulator.name, files: ['startup.js'] };
  assert.equal(await launchRequiresFullBuild(task, simulator.name), true);
  assert.equal(await launchRequiresFullBuild(task, web.name), false);
  task.launch_check.installed_tree = await currentLaunchTree(task);
  task.launch_check.confirmed_at = new Date().toISOString();
  assert.equal(await launchRequiresFullBuild(task, simulator.name), true);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  assert.equal(await launchRequiresFullBuild(task, simulator.name), true);
  assert.match(launchCheckCard(task, { targets: [] }, esc), /full release build and install/);
});

test('the operator restores a confirmed task’s board reason when its tree changes', async t => {
  const { repo, store, task } = await readyApp(t);
  const launch_check = { target: simulator.name, files: ['startup.js'], installed_tree: await currentLaunchTree(task), confirmed_at: new Date().toISOString() };
  assert.ok(launch_check.installed_tree);
  await store.updateTask(task.id, current => ({ ...current, launch_check, needs_you_reason: launchCheckText }));
  const operator = new StuckOperator(store, {} as TryManager);
  await operator.tick();
  assert.equal((await store.getTask(task.id)).needs_you_reason, readyReason);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  await operator.tick();
  assert.equal((await store.getTask(task.id)).needs_you_reason, readyReason);
});

test('finish-stop, rail and Changes actions include the bypass hint only on Accept rows', t => {
  const task = { state: 'stuck', launch_check: { files: ['startup.js'] } };
  const accept = '<button data-act="accept-anyway">Accept anyway</button>';
  const retry = '<button data-act="retry">Retry</button>';
  const move = () => {};
  for (const html of [accept, retry]) {
    const actions = t.mock.fn((_task, _options) => html);
    const rows = acceptRows(task, actions, { finishStop: true, mayBeFixed: true, move });
    assert.deepEqual([rows.stopped, rows.rail(task, { stagePart: 'side' }), rows.changes], [html, html, html]);
    const [stop, rail, changes] = actions.mock.calls.map(call => call.arguments[1]);
    assert.equal(stop.singlePrimary, true);
    assert.equal(stop.label({ key: 'retry', label: 'Retry' }), 'Retry');
    assert.deepEqual(rail, { stagePart: 'side', move });
    assert.deepEqual(changes, { stagePart: 'main', mayBeFixed: true, label: changeActionLabel, move });
  }
});

test('unknown simulator evidence explains the missing button for that tree only', async t => {
  const { repo, store, task } = await readyApp(t);
  const ready = await store.updateTask(task.id, current => ({ ...current, launch_check: { target: simulator.name, files: ['startup.js'] } }));
  const tree = await currentLaunchTree(ready);
  assert.ok(tree);
  await recordUnknownInstall(store, task.id, simulator.name, tree, new AbortController().signal);
  const unknown = await launchCheckView(store, await store.getTask(task.id));
  assert.deepEqual(unknown.launch_check, { installed: false, targets: [], unknown: true });
  const html = launchCheckCard(unknown.task, unknown.launch_check, esc);
  assert.match(html, /bundle identifier, find a matching simulator, or read the installed app/);
  assert.match(html, /simulator’s exact name.*--device.*connected device/);
  assert.doesNotMatch(html, /id="launch-check-action"/);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  assert.deepEqual((await launchCheckView(store, unknown.task)).launch_check, { installed: false, targets: [] });
});

test('opening an older Ready task records a launch check for changed app files', async t => {
  const { repo, git, store, task } = await readyApp(t);
  await writeFile(join(repo, 'base.txt'), 'Edited notes');
  assert.equal((await launchCheckView(store, task)).launch_check, undefined);
  await writeFile(join(repo, 'startup.js'), 'export const version = 2;');
  git('add', '-N', 'startup.js');
  const opened = await launchCheckView(store, task);
  assert.equal(opened.task.needs_you_reason, readyReason);
  assert.deepEqual(opened.task.launch_check, { target: simulator.name, files: ['startup.js'] });
  assert.deepEqual(opened.launch_check, { installed: false, targets: [] });
  assert.deepEqual((await store.getTask(task.id)).launch_check, opened.task.launch_check);
});

test('release target selection prefers project settings, then detection, then the earlier task choice', async t => {
  const { repo, store, project, task } = await readyApp(t, [phones, web, simulator]);
  const targets = await launchTargets(project, repo);
  await assert.rejects(store.saveProject({ release_target: 'Missing' }, project.id), /release build target/);
  const saved = await store.saveProject({ release_target: phones.name }, project.id);
  assert.equal(await pickLaunchTarget(saved, repo, targets, simulator.name), phones.name);
  assert.equal(await pickLaunchTarget({ ...saved, release_target: web.name }, repo, targets, phones.name), simulator.name);
  const tree = await currentLaunchTree(task);
  assert.ok(tree);
  const previous = await store.updateTask(task.id, current => ({ ...current, launch_check: { target: simulator.name, files: ['startup.js'], installed_tree: tree } }));
  const host = { save: (_: unknown, update: (current: typeof task) => typeof task) => store.updateTask(task.id, update) };
  await recordLaunchCheck(host, { controller: new AbortController() }, saved, previous, ['startup.js'], repo);
  assert.deepEqual((await store.getTask(task.id)).launch_check, { target: phones.name, files: ['startup.js'] });
  const cleared = await store.saveProject({ release_target: '' }, project.id);
  assert.equal(cleared.release_target, undefined);
  assert.equal(await pickLaunchTarget(cleared, repo, [phones], phones.name), phones.name);
});

test('the first target picked on a card is remembered without replacing a project preference', async t => {
  const { store, task, project } = await readyApp(t, [phones, simulator]);
  const unset = () => store.updateTask(task.id, current => ({ ...current, launch_check: { files: ['startup.js'] } }));
  const pick = (target: string) => taskTry(store, {} as TryManager, task.id, 'launch-check', { target });
  const second = await store.createTask(project.id, { title: 'Change sign-in', request: 'Update the sign-in screen.' });
  const waiting = await store.updateTask(second.id, current => ({
    ...current, state: 'ready', worktree: task.worktree, needs_you_reason: launchCheckText, launch_check: { files: ['signin.js'] },
  }));
  await unset();
  await pick(phones.name);
  assert.equal((await store.getProject(project.id)).release_target, phones.name);
  const opened = await launchCheckView(store, waiting);
  assert.deepEqual(opened.launch_check, { installed: false, targets: [] });
  assert.deepEqual(opened.task.launch_check, { target: phones.name, files: ['signin.js'] });
  assert.deepEqual((await store.getTask(second.id)).launch_check, opened.task.launch_check);
  await unset();
  await pick(simulator.name);
  assert.equal((await store.getTask(task.id)).launch_check?.target, simulator.name);
  assert.equal((await store.getProject(project.id)).release_target, phones.name);
});

test('a device launch check links the controls and reports each device’s latest other install', async t => {
  const { store, project, task } = await readyApp(t, [phones, simulator]);
  const other = async (title: string, since: string, device: string) => store.createTask(project.id, { title, request: 'Install the demo.' },
    current => ({ ...current, trying: { since, mode: 'full', target: phones.name, running: false, reason: '', output: '',
      devices: [{ id: device, name: device, status: 'installed' }] } }));
  await other('Earlier phone run', '2026-12-01T00:00:00Z', 'Demo iPhone');
  const phone = await other('Try Species navigation', '2026-12-02T00:00:00Z', 'Demo iPhone');
  const pad = await other('Try on iPad', '2026-12-03T00:00:00Z', 'Demo iPad');
  const ready = { ...task, launch_check: { target: 'Phones', files: ['startup.js'] } };
  const view = (await launchCheckView(store, ready)).launch_check;
  assert.deepEqual(view?.other_installs?.map(i => i.task).sort(), [phone.id, pad.id].sort());
  const html = launchCheckCard(ready, view, esc, project);
  assert.match(html, /under Connected devices, tick your phone and press Install on selected devices/);
  assert.match(html, /href="#try-devices"/);
  assert.ok(html.includes('last install on Demo iPhone was from <a href="/t/' + phone.id + '">Try Species navigation</a>'));
  assert.doesNotMatch(html, /does not include|id="launch-check-action"/);
  const newerOwn = await launchCheckView(store, { ...ready, launch_check: { ...ready.launch_check, installed_at: '2026-12-04T00:00:00Z' } });
  assert.equal(newerOwn.launch_check?.other_installs, undefined);
});

test('feature Try links only its ready stories waiting for launch confirmation', async t => {
  const { store, task } = await readyApp(t);
  const branch = 'feature/maps';
  const ready = await store.updateTask(task.id, item => ({ ...item, feature: branch, launch_check: { files: ['startup.js'] } }));
  const copy = await store.createTask(task.project, { title: 'Try maps', request: 'Try the branch' },
    item => ({ ...item, state: 'ready', feature_work: { action: 'try', branch } }));
  const view = await launchCheckView(store, copy);
  assert.deepEqual(view.launch_waiting, [{ id: ready.id, title: ready.title }]);
  assert.ok(launchWaitingCard(view.launch_waiting, esc).includes('href="/t/' + ready.id + '"'));
  await store.updateTask(ready.id, item => ({ ...item, launch_check: { ...item.launch_check!, installed_at: item.updated } }));
  assert.equal((await launchCheckView(store, copy)).launch_waiting, undefined);
});
