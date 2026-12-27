import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { transition } from '../src/core/transitions.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { queueFeatureUpdates } from '../src/worker/feature-updates.ts';
import { createFeature, featureAction } from '../src/server/features.ts';
import { createServer } from '../src/server/app.ts';
import { httpFetch, memoryAgent } from './http-fixture.ts';
import { fixture, until } from './worker-fixture.ts';

test('local base Try it answers without contacting origin', async t => {
  const f = await fixture(t);
  f.git('config', 'remote.origin.url', '.');
  f.git('config', 'remote.origin.uploadpack', 'touch contacted && git-upload-pack');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', try: [{ name: 'Phone', full: 'true' }] });
  const server = createServer(f.store), agent = memoryAgent(server), fetch = httpFetch(agent);
  t.after(() => { agent.destroy(); server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:4319/api/projects/trial/base-try';
  const marker = join(f.repo, 'contacted');
  const local = await (await fetch(url + '?local=1')).json() as any;
  assert.equal(local.branch, 'main');
  assert.deepEqual(local.targets, ['Phone']);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  await fetch(url);
  await readFile(marker);
});

test('base Try it prepares, reuses and refreshes a copy at the remote base tip', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'base-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  const ownerHead = f.git('rev-parse', 'HEAD');
  f.git('branch', 'Develop', ownerHead);
  const push = (parent: string, message: string) => {
    const tip = f.git('commit-tree', 'HEAD^{tree}', '-p', parent, '-m', message);
    f.git('push', '-q', remote, tip + ':refs/heads/Develop');
    return tip;
  };
  const first = push(ownerHead, 'First remote tip');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'Develop', try: [{ name: 'iPhone', full: 'true' }] });
  const server = createServer(f.store), agent = memoryAgent(server), fetch = httpFetch(agent);
  t.after(() => { agent.destroy(); server.closeAllConnections(); server.close(); });
  const request = (step?: string, commit?: string) => fetch('http://127.0.0.1:4319/api/projects/trial/base-try', step ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step, commit }),
  } : undefined);
  const read = async (step?: string, commit?: string) => {
    const res = await request(step, commit);
    assert.equal(res.status, 200);
    return await res.json() as any;
  };
  const copyHead = (path: string) => execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal((await read('fetch')).commit, first);
  const { task: copy } = await read('prepare', first);
  assert.equal(copy.base, first);
  assert.equal(copyHead(copy.worktree), first);
  assert.equal((await read('prepare', first)).task.id, copy.id);

  const tip = push(first, 'New remote tip');
  const state = await read();
  assert.equal(state.commit, tip);
  assert.deepEqual(state.copy, { id: copy.id, commit: first, running: false, moved: true, newer: 1 });
  assert.equal(f.git('rev-parse', 'refs/remotes/origin/Develop'), first);
  assert.equal((await read('fetch')).commit, tip);
  const conflict = await request('prepare', first);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { commit: string }).commit, tip);
  const { task: refreshed } = await read('prepare', tip);
  assert.notEqual(refreshed.id, copy.id);
  assert.equal(copyHead(refreshed.worktree), tip);
  assert.equal((await f.store.getTask(copy.id)).state, 'cancelled');
  assert.equal(f.git('rev-parse', 'HEAD'), ownerHead);
  assert.equal(f.git('branch', '--show-current'), 'main');

  const scratch = join(f.root, 'other-developer');
  execFileSync('git', ['clone', '-q', '-b', 'Develop', remote, scratch]);
  execFileSync('git', ['-C', scratch, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-q', '--allow-empty', '-m', 'Unfetched change']);
  execFileSync('git', ['-C', scratch, 'push', '-q', 'origin', 'Develop']);
  assert.deepEqual((await read()).copy, { id: refreshed.id, commit: tip, running: false, moved: true });
});

test('scenario: move a ready story to a feature and land both stories with the base untouched', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  await f.store.writeProject(project);
  const feature = (await createFeature(f.store, project, 'Background Assets')).branch;
  const second = await f.store.createTask('trial', { title: 'Add a second story', request: 'feature-second-story', feature, backlog: true });
  await assert.rejects(f.store.createTask('trial', { title: 'Base task', request: 'Wait for the story', after: [second.id] }), /same branch/);

  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.base, base);
  assert.equal(ready.feature, undefined);
  const moved = await f.store.editTask(ready.id, { feature });
  assert.equal(moved.feature, feature);
  assert.equal(moved.state, 'ready');
  assert.equal(moved.base, ready.base);
  assert.equal(moved.worktree, ready.worktree);
  assert.equal(moved.result, ready.result);
  assert.ok((await f.store.transition(ready.id, 'accept', undefined, undefined, { build: '999' })).ok);
  const first = await f.state('done');
  assert.ok(first.landed_commit);
  assert.equal(first.build, undefined);
  await assert.rejects(f.store.editTask(first.id, { feature: '' }), /before landing begins/);
  assert.equal((await f.store.getProject('trial')).last_build, project.last_build);

  await f.store.updateTask(second.id, task => ({
    ...task, state: 'queued', backlog: false, size: 'small', plan_version: PLAN_VERSION, plan: 'Add a feature file.'
  }));
  const next = await until(async () => {
    const latest = await f.store.getTask(second.id);
    return ['ready', 'stuck'].includes(latest.state) && latest;
  });
  assert.equal(next.state, 'ready', next.needs_you_reason);
  assert.equal(next.base, first.landed_commit);
  assert.ok((await f.store.transition(second.id, 'accept')).ok);
  const done = await until(async () => {
    const latest = await f.store.getTask(second.id);
    return ['done', 'stuck'].includes(latest.state) && latest;
  });
  assert.equal(done.state, 'done', done.needs_you_reason);
  const ref = (name: string) => execFileSync('git', ['--git-dir', remote, 'rev-parse', name], { encoding: 'utf8' }).trim();
  assert.equal(ref('main'), base);
  assert.equal(ref(feature), done.landed_commit);
  assert.equal(ref(feature + '^'), first.landed_commit);
  assert.equal(ref(feature + '^^'), base);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
  assert.equal(f.git('branch', '--show-current'), 'main');
});

test('scenario: a feature move preserves a plan and refuses running work or a missing starting commit', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const project = await f.store.getProject('trial');
  const feature = (await createFeature(f.store, project, 'Background Assets')).branch;
  const copy = await f.store.createTask(project.id, { title: 'Copy existing work', request: 'Use the existing changes', from_branch: 'existing-work', backlog: true });
  await assert.rejects(f.store.editTask(copy.id, { feature }), /Choose a task that does not copy another branch/);
  const id = f.task.id;
  const startingCommit = f.git('rev-parse', 'HEAD');
  await f.store.updateTask(id, task => ({ ...task, state: 'running', base: startingCommit }));
  await assert.rejects(f.store.editTask(id, { feature }), /Wait for this step to finish/);
  await f.store.updateTask(id, task => ({ ...task, state: 'plan-ready', plan: 'Keep this plan.' }));
  const dependent = await f.store.createTask(project.id, { title: 'Wait for the answer', request: 'Use the answer', after: [id] });
  const backlog = await f.store.createTask(project.id, { title: 'Wait for the follow-up', request: 'Use the follow-up', after: [dependent.id], backlog: true });
  const batch = await f.store.createTask(project.id, { title: 'Plan the follow-up', request: 'Plan these items', kind: 'batch' },
    task => ({ ...task, batch: { items: [backlog.id, copy.id] } }));
  const fix = { task: backlog.id, waits_on: dependent.id, after: [] };
  await assert.rejects(f.store.editTask(id, { feature }), {
    status: 409,
    message: new RegExp(backlog.id + ' is part of an open batch'),
    fix,
  });
  for (const task of [f.task, dependent, backlog]) assert.equal((await f.store.getTask(task.id)).feature, undefined);
  await f.store.updateTask(batch.id, task => ({ ...task, state: 'cancelled' }));
  assert.equal((await f.store.editTask(id, { feature })).plan, 'Keep this plan.');
  for (const [waiter, waitsOn] of [[dependent, id], [backlog, dependent.id]] as const) {
    const moved = await f.store.getTask(waiter.id);
    assert.equal(moved.feature, feature);
    assert.deepEqual(moved.after, [waitsOn]);
  }
  assert.equal((await f.store.editTask(id, { feature: '' })).feature, undefined);
  await f.store.updateTask(backlog.id, task => ({ ...task, state: 'queued', base: startingCommit }));
  await assert.rejects(f.store.editTask(id, { feature }), {
    status: 409,
    message: new RegExp(backlog.id + " has already started, so it can't follow " + dependent.id),
    fix,
  });
  for (const task of [f.task, dependent, backlog]) assert.equal((await f.store.getTask(task.id)).feature, undefined);
  await f.store.updateTask(backlog.id, task => ({ ...task, state: 'running' }));
  await f.store.editTask(fix.task, { after: fix.after, stop_waiting_on: fix.waits_on });
  assert.equal((await f.store.editTask(id, { feature })).feature, feature);
  assert.equal((await f.store.getTask(backlog.id)).feature, undefined);
  await f.store.editTask(id, { feature: '' });

  f.git('commit', '--allow-empty', '-qm', 'New starting commit');
  const base = f.git('rev-parse', 'HEAD');
  await f.store.updateTask(id, task => ({ ...task, base }));
  await assert.rejects(f.store.editTask(id, { feature }), /starting commit is not in feature\/background-assets.*up to date first/);
  assert.equal((await f.store.getTask(id)).feature, undefined);
});

test('scenario: a feature merges newer base work, checks it and finishes as one commit', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-q', '-u', 'origin', 'main');
  const project = { ...await f.store.getProject('trial'), base: 'main', keep_local_base: false };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch;
  await f.store.editTask(f.task.id, { feature: branch });
  await f.start();
  const ready = await f.state('ready');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const story = await f.state('done');

  await writeFile(join(f.repo, 'base.txt'), 'New base work.\n');
  f.git('add', 'base.txt'); f.git('commit', '-qm', 'New base work'); f.git('push', '-q', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');
  const update = await until(async () => (await f.store.listTasks('trial')).find(task =>
    task.feature_work?.action === 'sync' && ['done', 'stuck'].includes(task.state)));
  assert.equal(update.state, 'done', update.needs_you_reason);
  assert.ok((await f.store.readEvents(update.id)).some(event => event.type === 'check-passed'));
  assert.equal(f.git('rev-list', '--parents', '-1', update.landed_commit), [update.landed_commit, story.landed_commit, base].join(' '));

  const { task: review } = await featureAction(f.store, project, branch, 'finish');
  assert.ok(review);
  const reviewed = await until(async () => {
    const task = await f.store.getTask(review.id);
    return ['ready', 'stuck'].includes(task.state) && task;
  });
  assert.equal(reviewed.state, 'ready', reviewed.needs_you_reason);
  assert.equal(reviewed.feature_work.reviewed_base, base);
  assert.match(reviewed.feature_work.suggested_message, /^Background Assets: answer fix/);
  assert.ok(reviewed.feature_work.suggestion_tried);
  assert.deepEqual(reviewed.feature_work.checks, [{ name: 'Project check 1', passed: true }]);
  const afterAttempt = () => until(async () => {
    const task = await f.store.getTask(review.id);
    return task.state !== 'landing' && task;
  });
  for (const edit of ['empty commit', 'unstaged edit']) {
    const file = join(reviewed.worktree, 'base.txt');
    if (edit === 'empty commit') f.git('-C', reviewed.worktree, 'commit', '--allow-empty', '-qm', 'Unreviewed');
    else await writeFile(file, 'Unreviewed edit.\n');
    assert.ok((await f.store.transition(review.id, 'accept')).ok);
    const stopped = await afterAttempt();
    assert.equal(stopped.state, 'stuck');
    assert.match(stopped.needs_you_reason, edit === 'empty commit' ? /different commit/ : /staged or uncommitted/);
    assert.match(stopped.needs_you_reason, /Try again/);
    if (edit === 'unstaged edit') await writeFile(file, 'New base work.\n');
    assert.ok((await f.store.transition(review.id, 'retry')).ok);
    const checked = await afterAttempt();
    assert.equal(checked.state, 'ready', checked.needs_you_reason);
    assert.equal(checked.reviewed_change.head, f.git('-C', reviewed.worktree, 'rev-parse', 'HEAD'));
  }
  f.git('fetch', '-q', 'origin', 'main');
  assert.equal(f.git('rev-parse', 'origin/main'), base);
  const message = 'Finish Background Assets\n\n' + story.id + ' ' + story.title;
  assert.ok((await f.store.transition(review.id, 'accept', undefined, undefined, { feature_message: message })).ok);
  const finished = await until(async () => {
    const task = await f.store.getTask(review.id);
    return ['done', 'stuck'].includes(task.state) && task;
  });
  assert.equal(finished.state, 'done', finished.needs_you_reason);
  f.git('fetch', '-q', 'origin', 'main', branch);
  assert.equal(f.git('rev-parse', 'origin/main'), finished.landed_commit);
  assert.equal(f.git('rev-list', '--parents', '-1', 'origin/main'), finished.landed_commit + ' ' + base);
  assert.equal(f.git('show', '-s', '--format=%B', 'origin/main'), message + '\n\nForeman task ' + review.id);
  assert.equal(f.git('rev-parse', 'origin/' + branch), update.landed_commit);
  assert.equal(f.git('rev-parse', 'HEAD'), base);
});

test('scenario: a failed feature message suggestion falls back and is not tried again on recheck', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-q', '-u', 'origin', 'main');
  const project = { ...await f.store.getProject('trial'), base: 'main' };
  const { branch } = await createFeature(f.store, project, 'Background Assets');
  await f.store.editTask(f.task.id, { feature: branch });
  await f.store.updateTask(f.task.id, task => ({ ...task, title: 'feature-message-fails' }));
  await f.start();
  await f.state('ready');
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.state('done');
  const { task: review } = await featureAction(f.store, project, branch, 'finish');
  assert.ok(review);
  const reviewed = () => until(async () => {
    const task = await f.store.getTask(review.id);
    assert.notEqual(task.state, 'stuck', task.needs_you_reason);
    return task.state === 'ready' && task;
  });
  const first = await reviewed();
  const tried = first.feature_work.suggestion_tried;
  assert.ok(tried);
  assert.equal(first.feature_work.suggested_message, undefined);
  f.git('commit', '--allow-empty', '-qm', 'New base work');
  f.git('push', '-q', 'origin', 'main');
  assert.ok((await f.store.transition(review.id, 'accept', undefined, undefined, { feature_message: 'Owner edit' })).ok);
  const again = await reviewed();
  assert.equal(again.feature_work.reviewed_base, f.git('rev-parse', 'HEAD'));
  assert.equal(again.feature_work.suggestion_tried, tried);
  assert.equal(again.feature_work.suggested_message, undefined);
});

test('scenario: feature landing stops when an earlier commit held a withheld shared file', async t => {
  const f = await fixture(t), file = '.fake-withheld.txt';
  const remote = join(f.root, 'feature-origin.git'), copy = join(f.root, 'feature-copy');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await writeFile(join(f.repo, file), 'Fixture only\n');
  const project = { ...await f.store.getProject('trial'), base: 'main', share: [file], share_agents: { [file]: false } };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch;
  f.git('worktree', 'add', '--detach', copy, 'HEAD');
  const git = (...args: string[]) => f.git('-C', copy, ...args);
  await writeFile(join(copy, 'answer.js'), 'export const answer = 42;\n');
  await writeFile(join(copy, file), 'Fixture only\n');
  git('add', '-f', file, 'answer.js'); git('commit', '-qm', 'Track the withheld fixture');
  git('rm', '--cached', file); git('commit', '-qm', 'Untrack the withheld fixture');
  git('push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  const tip = git('rev-parse', 'HEAD');
  f.git('commit', '--allow-empty', '-qm', 'Advance the base'); f.git('push', '-q', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');

  assert.ok((await f.store.transition(f.task.id, 'cancel')).ok);
  await f.start();
  const update = await until(async () => (await f.store.listTasks('trial')).find(task =>
    task.feature_work?.action === 'sync' && ['done', 'stuck'].includes(task.state)));
  assert.equal(update.state, 'stuck', update.needs_you_reason);
  assert.match(update.needs_you_reason, /^An earlier commit on this feature branch contains \.fake-withheld\.txt/);
  assert.match(update.needs_you_reason, /already pushed.*new feature branch/);
  assert.ok(update.needs_you_reason.includes(`already pushed to origin/${branch}`));
  assert.ok(update.needs_you_reason.includes(`cancel this task. Once the work has moved, delete ${branch} on the remote`));
  assert.match(update.needs_you_reason, /password or key/);
  assert.equal(stuckReason(update.needs_you_reason).key, 'withheld-history');
  const ref = (name: string) => execFileSync('git', ['--git-dir', remote, 'rev-parse', name], { encoding: 'utf8' }).trim();
  assert.equal(ref('main'), base);
  assert.equal(ref(branch), tip);
});

test('scenario: feature Update gives history advice when the withheld shared file is still tracked', async t => {
  const f = await fixture(t), file = 'assets/withheld-fixture.txt', remote = join(f.root, 'feature-origin.git');
  await mkdir(join(f.repo, 'assets'));
  await writeFile(join(f.repo, file), 'Base fixture\n');
  await writeFile(join(f.repo, 'assets/.fake-shared.txt'), 'Shared fixture\n');
  f.git('add', file); f.git('commit', '-qm', 'Track the base fixture');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const project = { ...await f.store.getProject('trial'), base: 'main', share: ['assets'], share_agents: { [file]: false } };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch, copy = join(f.root, 'feature-copy');
  f.git('worktree', 'add', '--detach', copy, 'HEAD');
  await writeFile(join(copy, file), 'Feature fixture\n');
  await writeFile(join(copy, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', copy, 'commit', '-qam', 'Edit the withheld fixture');
  f.git('-C', copy, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  f.git('commit', '--allow-empty', '-qm', 'Advance the base'); f.git('push', '-q', 'origin', 'main');

  assert.ok((await f.store.transition(f.task.id, 'cancel')).ok);
  await f.start();
  const update = await until(async () => (await f.store.listTasks('trial')).find(task =>
    task.feature_work?.action === 'sync' && ['done', 'stuck'].includes(task.state)));
  assert.equal(update.state, 'stuck', update.needs_you_reason);
  assert.equal(stuckReason(update.needs_you_reason).key, 'withheld-tracked');
  assert.ok(update.needs_you_reason.includes(`These commits are already pushed to origin/${branch}`));
  assert.doesNotMatch(update.needs_you_reason, /restore the base version|The task changed this file/);
});

test('scenario: feature Update gives base advice when only the base changed a withheld shared file', async t => {
  const f = await fixture(t), file = '.fake-withheld.txt', remote = join(f.root, 'feature-origin.git');
  const baseCopy = join(f.root, 'base-copy'), featureCopy = join(f.root, 'feature-copy');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await writeFile(join(f.repo, file), 'Shared fixture\n');
  f.git('worktree', 'add', '--detach', baseCopy, 'HEAD');
  const baseGit = (...args: string[]) => f.git('-C', baseCopy, ...args);
  await writeFile(join(baseCopy, file), 'Base fixture\n');
  baseGit('add', '-f', file); baseGit('commit', '-qm', 'Track the withheld fixture on the base');
  baseGit('push', '-q', 'origin', 'HEAD:main');
  const project = { ...await f.store.getProject('trial'), base: 'main', share: [file], share_agents: { [file]: false } };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch;
  f.git('worktree', 'add', '--detach', featureCopy, baseGit('rev-parse', 'HEAD'));
  await writeFile(join(featureCopy, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', featureCopy, 'commit', '-qam', 'Fix the answer on the feature');
  f.git('-C', featureCopy, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  await writeFile(join(baseCopy, file), 'Updated base fixture\n');
  baseGit('commit', '-qam', 'Edit the withheld fixture on the base');
  baseGit('push', '-q', 'origin', 'HEAD:main');

  assert.ok((await f.store.transition(f.task.id, 'cancel')).ok);
  await f.start();
  const update = await until(async () => (await f.store.listTasks('trial')).find(task =>
    task.feature_work?.action === 'sync' && ['done', 'stuck'].includes(task.state)));
  assert.equal(update.state, 'stuck', update.needs_you_reason);
  assert.equal(stuckReason(update.needs_you_reason).key, 'withheld-tracked');
  assert.match(update.needs_you_reason, /tracked on the base branch itself.*git rm --cached/);
  assert.doesNotMatch(update.needs_you_reason, /Rewrite them|new feature branch/);
});

test('scenario: feature landing distinguishes partly pushed withheld history', async t => {
  const f = await fixture(t), file = '.fake-withheld.txt', remote = join(f.root, 'feature-origin.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await writeFile(join(f.repo, file), 'Fixture only\n');
  const project = { ...await f.store.getProject('trial'), base: 'main', share: [file], share_agents: { [file]: false } };
  await f.store.writeProject(project);
  const branch = (await createFeature(f.store, project, 'Background Assets')).branch, copy = join(f.root, 'feature-copy');
  f.git('worktree', 'add', '--detach', copy, 'HEAD');
  await writeFile(join(copy, file), 'Fixture only\n');
  await writeFile(join(copy, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', copy, 'add', '-f', file, 'answer.js'); f.git('-C', copy, 'commit', '-qm', 'Track the withheld fixture');
  f.git('-C', copy, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
  f.git('commit', '--allow-empty', '-qm', 'Advance the base'); f.git('push', '-q', 'origin', 'main');

  assert.ok((await f.store.transition(f.task.id, 'cancel')).ok);
  await queueFeatureUpdates(f.store, [], await f.store.readSettings());
  const update = (await f.store.listTasks('trial')).find(task => task.feature_work?.action === 'sync');
  assert.ok(update?.worktree && update.branch);
  f.git('worktree', 'add', '-qb', update.branch, update.worktree, update.base!);
  f.git('-C', update.worktree, 'rm', '--', file); f.git('-C', update.worktree, 'commit', '-qm', 'Untrack the withheld fixture locally');
  await f.start();
  const stopped = await until(async () => {
    const current = await f.store.getTask(update.id);
    return ['done', 'stuck'].includes(current.state) && current;
  });
  assert.equal(stopped.state, 'stuck', stopped.needs_you_reason);
  assert.equal(stuckReason(stopped.needs_you_reason).key, 'withheld-history');
  assert.ok(stopped.needs_you_reason.includes(`Some of these commits are already pushed to origin/${branch} and some are only in your local copy`));
  assert.doesNotMatch(stopped.needs_you_reason, /These commits are already pushed/);
});
