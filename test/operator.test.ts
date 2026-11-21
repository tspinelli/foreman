import test from 'node:test';
import assert from 'node:assert/strict';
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
