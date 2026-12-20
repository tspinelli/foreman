import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { buildDetails } from '../src/server/builds.ts';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { StuckOperator } from '../src/server/operator.ts';
import { TryManager } from '../src/worker/try.ts';

for (const scenario of ['preparation', 'saved result', 'accept-lock', 'landing']) {
  test(`operator handles stuck ${scenario} once`, async t => {
    const { store, root, git } = await fixture(t);
    const task = await store.createTask('trial', { title: 'Test repair', request: '' });
    const worktree = join(root, 'copy');
    git('worktree', 'add', '-qb', 'task-copy', worktree);
    const error = scenario === 'accept-lock' ? 'Podfile.lock does not match its dependencies' : 'Setup exited early';
    const reason = "Couldn't get the project ready: " + error;
    const result = { summary: 'Coding finished', how_to_test: '', learned: [], check_steps: [], watch_for: [] };
    await store.updateTask(task.id, current => ({ ...current, worker: scenario === 'saved result' ? { epoch: 'first', spent_ms: 0, tokens: 0, result } : undefined, state: 'running', worktree, branch: 'task-copy',
      preparation: { log: 'preparation.log', error }, landing: scenario === 'landing' ? { checks_pending: false } : undefined }));
    assert.ok((await store.transition(task.id, 'stuck', reason)).ok);
    const trying = new TryManager(store);
    t.after(() => trying.close());
    const operator = new StuckOperator(store, trying);
    await operator.tick();
    if (scenario === 'preparation') {
      assert.equal((await store.getTask(task.id)).state, 'queued');
      await store.updateTask(task.id, current => ({ ...current, state: 'running' }));
      assert.ok((await store.transition(task.id, 'stuck', reason)).ok);
    }
    await operator.tick();
    await operator.tick();
    const events = (await store.readEvents(task.id)).filter(e => e.type.startsWith('operator-'));
    assert.equal((await store.getTask(task.id)).state, 'stuck');
    assert.deepEqual(events.map(e => e.type), scenario === 'preparation' ? ['operator-repair', 'operator-stopped'] : ['operator-repair']);
    if (scenario === 'saved result') assert.deepEqual((await store.getTask(task.id)).worker?.result, result);
    assert.equal(events[0].data.auto, scenario === 'preparation');
    assert.match(events[0].text, scenario === 'preparation' ? /retry preparation/ : scenario === 'accept-lock' ? /Accept CocoaPods lockfile/ : /Try again/);
  });
}

test('a committed lockfile replaces the earlier operator repair with Try again', async t => {
  const { store, root, git } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Repair pods', request: '' });
  const worktree = join(root, 'copy'), base = git('rev-parse', 'HEAD');
  git('worktree', 'add', '-qb', 'task-copy', worktree);
  const error = "This task's Podfile.lock does not match its dependencies";
  await store.updateTask(task.id, current => ({ ...current, state: 'running', worktree, base, branch: 'task-copy', preparation: { log: 'preparation.log', error } }));
  assert.ok((await store.transition(task.id, 'stuck', "Couldn't get the project ready: " + error)).ok);
  const stop = (await store.readEvents(task.id)).findLast(event => event.type === 'stuck');
  assert.equal(stop?.data.head, base);
  assert.equal(stop?.data.base_tip, base);
  const trying = new TryManager(store);
  t.after(() => trying.close());
  const operator = new StuckOperator(store, trying);
  await operator.tick();
  await writeFile(join(worktree, 'Podfile.lock'), 'updated fixture');
  git('-C', worktree, 'add', 'Podfile.lock');
  git('-C', worktree, 'commit', '-qm', 'Update lockfile');
  const details = await buildDetails(store, task.id);
  assert.equal(details.may_be_fixed?.checks_only, true);
  assert.ok(!details.diagnoses?.some(d => d.fixes.includes('accept-lock')));
  await operator.tick();
  await operator.tick();
  const repairs = (await store.readEvents(task.id)).filter(e => e.type === 'operator-repair');
  assert.equal(repairs.length, 2);
  assert.match(repairs[0].text, /Accept CocoaPods lockfile/);
  assert.match(repairs[1].text, /This may be fixed now.*Podfile.lock was committed/);
  assert.match((await store.getTask(task.id)).stop_advice!, /Try again.*Podfile.lock was committed/);
  await store.updateTask(task.id, current => ({ ...current,
    merge_review: { head: base, incoming: base, index: '', files: ['Podfile.lock'], hashes: ['0'.repeat(64)], checks: { passed: ['Tests'] } },
  }));
  assert.equal((await buildDetails(store, task.id)).may_be_fixed, undefined);
});

test('an adoption on a changed copy is not refused because an earlier copy was adopted', async t => {
  const { store, root, git } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Adopt again', request: '' });
  const worktree = join(root, 'copy');
  git('worktree', 'add', '-qb', 'task-copy', worktree);
  const error = "This task's Podfile.lock does not match its dependencies";
  await store.updateTask(task.id, current => ({ ...current, state: 'running', worktree, branch: 'task-copy', preparation: { log: 'preparation.log', error } }));
  const ask = (head: string) => ({ kind: 'stuck' as const, key: 'prepare', reason: error, copy: { head, base: '', dirty: false }, default: 'adopt-generated' });
  assert.ok((await store.transition(task.id, 'stuck', "Couldn't get the project ready: " + error, undefined, { ask: ask('earlier') })).ok);
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'operator-repair', text: 'Foreman repaired this itself.', data: { reason: 'prepare', action: 'accept-lock', auto: true } });
  await store.updateTask(task.id, current => ({ ...current, state: 'running' }));
  assert.ok((await store.transition(task.id, 'stuck', "Couldn't get the project ready: " + error, undefined, { ask: ask('changed') })).ok);
  const trying = new TryManager(store);
  t.after(() => trying.close());
  await new StuckOperator(store, trying).tick();
  const texts = (await store.readEvents(task.id)).filter(e => e.type.startsWith('operator-')).map(e => e.text);
  assert.equal(texts.length, 2);
  assert.doesNotMatch(texts[1], /The same problem came back/);
});
