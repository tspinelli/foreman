import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { taskDiff } from '../src/server/diff.ts';
import { checkAbsorbedWork, copyBranch, diffBetween, reviewFingerprint, reviewRoundChanges, forkPoint, changedFiles } from '../src/worker/git.ts';
import { mountDiff } from '../src/ui/diff.js';
import { parseConflicts, mapResults, conflictSentence, resultOrigins } from '../src/ui/conflicts.js';

async function branchFixture(t: TestContext) {
  const { repo, store, git } = await fixture(t);
  const project = await store.getProject('trial');
  const original = git('rev-parse', 'HEAD'), branch = 'foreman/this-task';
  git('switch', '-qc', branch);
  const task = { ...await store.createTask('trial', { title: 'Change own.txt', request: 'Change own.txt' }), branch, base: original, worktree: repo };
  const commit = async (name: string) => {
    await writeFile(join(repo, name + '.txt'), name + '\n');
    git('add', name + '.txt'); git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const signal = AbortSignal.timeout(20000);
  const check = async (taskBranches?: string[]) => {
    const stamp = await reviewFingerprint(task, project.base, signal);
    await checkAbsorbedWork(task, stamp, stamp.commit, signal, taskBranches);
  };
  return { repo, store, project, task, branch, git, original, commit, check, signal };
}

test('review, changed paths and the owner diff follow a base merged since task creation', async t => {
  const f = await branchFixture(t);
  const own = await f.commit('own');
  const before = await reviewFingerprint(f.task, f.project.base, f.signal);
  f.git('switch', '-q', 'main');
  const upstream = await f.commit('upstream');
  f.git('switch', '-q', f.branch);
  f.git('merge', '-q', '--no-edit', 'main');
  const stamp = await reviewFingerprint(f.task, f.project.base, f.signal);
  assert.equal(stamp.fork, upstream);
  assert.notEqual(stamp.hash, before.hash);
  assert.deepEqual(await changedFiles(f.task, f.project, f.signal), ['own.txt']);
  const patch = await diffBetween(f.task, f.project, stamp.fork, f.signal, stamp.commit);
  assert.equal(await diffBetween(f.task, { ...f.project, share_agents: { 'own.txt': false } }, stamp.fork, f.signal, stamp.commit), '');
  assert.match(patch, /own\.txt/);
  assert.doesNotMatch(patch, /upstream\.txt/);
  assert.equal((await taskDiff(f.store, f.task)).diff, patch);
  assert.match((await taskDiff(f.store, f.task, { since: own })).diff, /upstream\.txt/);
  await f.check();
  f.git('branch', '-f', 'main', 'HEAD');
  assert.equal((await taskDiff(f.store, f.task)).diff, '');
  assert.match((await taskDiff(f.store, f.task, { since: upstream })).diff, /own\.txt/);
  // The task tree and HEAD have not moved since the first stamp at this merge commit.
  assert.notEqual((await reviewFingerprint(f.task, f.project.base, f.signal)).hash, stamp.hash);
});

test('review diffs include only the explicitly shared secret-looking file', async t => {
  const f = await branchFixture(t);
  await f.commit('.env.example');
  await f.commit('.env.other');
  assert.equal(await diffBetween(f.task, f.project, f.original, f.signal), '');
  const shared = { ...f.project, share_agents: { '.env.example.txt': true } };
  const patch = await diffBetween(f.task, shared, f.original, f.signal);
  assert.match(patch, /^\+\.env\.example$/m);
  assert.doesNotMatch(patch, /\.env\.other/);
});

test('review round after a base move distinguishes a fix from landed lines in the same file', async t => {
  const f = await branchFixture(t);
  const previous = await f.commit('own');
  f.git('switch', '-q', 'main');
  const fork = await f.commit('upstream');
  f.git('switch', '-q', f.branch);
  f.git('merge', '-q', '--no-edit', 'main');
  await writeFile(join(f.repo, 'upstream.txt'), 'upstream\nfix\n');
  f.git('commit', '-qam', 'Fix the reviewed defect');
  const round = await reviewRoundChanges(f.task, f.project, previous, f.git('rev-parse', 'HEAD'), fork, f.signal);
  assert.match(round.guidance, /previous task diff[\s\S]*\+own/);
  assert.doesNotMatch(round.guidance, /upstream/);
  assert.deepEqual(round.lines.get('upstream.txt'), [[2, 2]]);
  assert.deepEqual(round.lines.get('own.txt'), []);
});

test('project fork uses both available base tips and explains incomparable or missing ancestors', async t => {
  const f = await branchFixture(t);
  f.git('switch', '-qc', 'remote-base', 'main');
  const remote = await f.commit('remote');
  f.git('update-ref', 'refs/remotes/origin/main', remote);
  f.git('switch', '-q', 'main');
  await f.commit('local');
  f.git('switch', '-q', f.branch);
  f.git('merge', '--ff-only', remote);
  await f.commit('own');
  assert.equal(await forkPoint(f.repo, 'HEAD', '', f.signal), remote);
  f.git('merge', '-q', '--no-edit', 'main');
  const unclear = /Foreman can't tell where this task's work starts on main/;
  await assert.rejects(forkPoint(f.repo, 'HEAD', 'main', f.signal), /multiple possible fork points/);
  await assert.rejects(taskDiff(f.store, f.task), unclear);
  f.git('branch', '-D', 'main');
  assert.equal(await forkPoint(f.repo, 'HEAD', 'main', f.signal), remote);
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  await assert.rejects(forkPoint(f.repo, 'HEAD', 'main', f.signal), /Neither main nor origin\/main exists/);
  assert.match((await taskDiff(f.store, f.task, { since: remote })).diff, /own\.txt/);
  f.git('switch', '--orphan', 'main');
  await f.commit('unrelated');
  f.git('switch', '-q', f.branch);
  await assert.rejects(forkPoint(f.repo, 'HEAD', 'main', f.signal), /no common ancestor/);
});

for (const source of ['merged task', 'copied task', 'copied base']) {
  test('absorbed work identifies the source, commit and subject of a ' + source, async t => {
    const f = await branchFixture(t);
    await f.commit('own');
    const branch = source === 'copied base' ? 'main' : 'foreman/other-task';
    if (branch === 'main') f.git('switch', '-q', branch);
    else f.git('switch', '-qc', branch, f.original);
    const foreign = await f.commit('foreign');
    f.git('switch', '-q', f.branch);
    if (source === 'merged task') f.git('merge', '-q', '--no-edit', branch);
    else f.git('cherry-pick', foreign);
    const candidate = source === 'merged task' ? foreign : f.git('rev-parse', 'HEAD');
    await assert.rejects(() => f.check(['foreman/other-task']), (e: Error) => {
      assert.ok(e.message.startsWith("This task's branch also contains work from " + branch));
      assert.ok(e.message.includes(candidate.slice(0, 12) + ' foreign'));
      assert.match(e.message, /current base main/);
      assert.match(e.message, /reviewer would judge/);
      assert.match(e.message, /Remove .*Try again/);
      if (source === 'copied base') assert.match(e.message, /same patch is already on/);
      else assert.match(e.message, /Check that foreman\/other-task is the branch of a real Foreman task/);
      return true;
    });
  });
}

test('review refuses to suggest landing absorbed work from an unowned Foreman branch', async t => {
  const f = await branchFixture(t);
  await f.commit('own');
  f.git('switch', '-qc', 'foreman/fake', f.original);
  const foreign = await f.commit('foreign');
  f.git('switch', '-q', f.branch);
  f.git('cherry-pick', foreign);
  await assert.rejects(() => f.check(['foreman/real']), (error: Error) => {
    assert.match(error.message, /^This task's branch also contains work from foreman\/fake:/);
    assert.match(error.message, /foreman\/fake is not the branch of any Foreman task in this project/);
    assert.doesNotMatch(error.message, /land it on/);
    return true;
  });
});

test('Copy from branch approves the recorded patches while other imports still stop review', async t => {
  const f = await branchFixture(t);
  await f.commit('own');
  const source = 'foreman/selected';
  f.git('switch', '-qc', source, f.original);
  await f.commit('requested');
  f.git('switch', '-qc', 'foreman/another');
  const unrelated = await f.commit('unrelated');
  f.git('switch', '-q', f.branch);
  const copied = await copyBranch(f.task, source, f.signal);
  const task = { ...f.task, from_branch_copied: copied };
  const check = async () => {
    const stamp = await reviewFingerprint(task, f.project.base, f.signal);
    await checkAbsorbedWork(task, stamp, stamp.commit, f.signal);
  };
  await check();
  f.git('cherry-pick', unrelated);
  await assert.rejects(check, /work from foreman\/another: [a-f0-9]+ unrelated/);
});

test('a private side merge and a downstream task with the same ancestors both pass', async t => {
  const f = await branchFixture(t);
  await f.commit('own');
  f.git('switch', '-qc', 'private-side', 'main');
  await f.commit('side');
  f.git('switch', '-q', f.branch);
  f.git('merge', '-q', '--no-edit', 'private-side');
  f.git('switch', '-qc', 'foreman/downstream');
  await f.commit('downstream');
  f.git('switch', '-q', f.branch);
  await f.check();
});

test('conflict snapshots support both marker styles and leave incomplete blocks in context', () => {
  const text = ['before', '<<<<<<< HEAD', 'task', '||||||| base', 'old', '=======', 'main', '>>>>>>> incoming',
    'between', '<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> incoming', '<<<<<<< unfinished', 'after'].join('\r\n');
  assert.deepEqual(parseConflicts(text), [
    { stable: ['before'] }, { conflict: { ours: ['task'], base: ['old'], theirs: ['main'] } },
    { stable: ['between'] }, { conflict: { ours: ['a'], base: null, theirs: ['b'] } },
    { stable: ['<<<<<<< unfinished', 'after'] },
  ]);
});

test('conflict results use ordered stable anchors and share a range when the boundary is unclear', () => {
  const block = '<<<<<<< HEAD\ntask\n=======\nmain\n>>>>>>> incoming';
  const source = ['old preface', 'start', block, 'anchor', block, block, '}', block, 'end'].join('\n');
  const proposed = ['new preface', 'start', 'first', 'anchor', 'second', '}', 'third', '}', 'fourth', 'end'];
  const { cards, outside } = mapResults(parseConflicts(source), proposed.join('\n'));
  assert.deepEqual(cards.map(c => [c.start, c.end, c.sure, c.count, c.result]), [
    [2, 3, true, 1, ['first']], [4, 9, false, 3, ['second', '}', 'third', '}', 'fourth']],
  ]);
  assert.equal(outside, ['old preface', ...proposed.slice(1), ''].join('\n'));
});

test('conflict sentences describe the kept occurrences and call out text found only in the base', () => {
  const card = { base: ['original:existing'], ours: ['waive block_only existing'], theirs: ['existing ask warning auto'],
    result: ['waive block_only existing ask warning auto'], sure: true };
  assert.equal(conflictSentence(card), 'Kept both: the task added waive and block_only; main added ask, warning, and auto.');
  const multiline = { base: ['A'], ours: ['A', 'B'], theirs: ['A', 'C'], result: ['A', 'B', 'C'], sure: true };
  assert.equal(conflictSentence(multiline), 'Kept both: the task added B; main added C.');
  assert.equal(resultOrigins(multiline).result.some((t: { origin: string }) => t.origin === 'new'), false);
  assert.equal(conflictSentence({ ...multiline, base: null, theirs: ['A'], result: multiline.ours }),
    'Rewrote this part; compare the versions below.');
  assert.equal(conflictSentence({ ...card, result: card.ours }), "Kept this task's version; main's change (ask, warning, and auto) was left out.");
  const edited = { ...card, result: ['waive waive ask original'] };
  const { result } = resultOrigins(edited);
  assert.deepEqual(result.filter((t: { text: string }) => t.text.trim()).map((t: { origin: string }) => t.origin), ['task', 'new', 'main', 'new']);
  assert.match(conflictSentence(edited), /wrote new text that is in neither version: waive and original\./);
  assert.equal(conflictSentence({ ...card, sure: false }), 'Rewrote this part; compare the versions below.');
});

function browser(t: TestContext) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
  for (const [key, value] of Object.entries({ localStorage: storage, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }) })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return storage;
}

function viewer(before: string, after: string) {
  const listeners = new Map();
  const host = {
    innerHTML: '',
    contains: () => true,
    querySelector: () => null,
    addEventListener: (name: string, fn: Function) => listeners.set(name, fn),
  };
  mountDiff(host, { before, after, name: 'Rules' });
  return { host, split: () => listeners.get('click')({ target: { closest: () => ({ dataset: { view: 'split' } }) } }) };
}

test('supplied text shows the same additions and removals in both layouts', t => {
  browser(t);
  const { host, split } = viewer('a\nb\nc', 'a\nB\nc\nd');
  const counts = /class="p">\+2<\/b> <b class="m">−1</;
  assert.match(host.innerHTML, /table class="unified wrap"/);
  assert.match(host.innerHTML, counts);
  split();
  assert.match(host.innerHTML, /table class="split wrap"/);
  assert.match(host.innerHTML, /class="code d">b<\/td>.*class="code a">B<\/td>/);
  assert.match(host.innerHTML, counts);
  assert.doesNotMatch(host.innerHTML, /data-comment|data-since/);
});

test('viewers share the saved layout and work when storage is unavailable', t => {
  const storage = browser(t);
  viewer('old', 'new').split();
  assert.match(viewer('', 'another change').host.innerHTML, /table class="split wrap"/);
  storage.getItem = storage.setItem = () => { throw new Error('Storage unavailable'); };
  const { host, split } = viewer('old', '');
  assert.match(host.innerHTML, /table class="unified wrap"/);
  split();
  assert.match(host.innerHTML, /table class="split wrap"/);
});
