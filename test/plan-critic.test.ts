import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { Worker } from '../src/worker/index.ts';

for (const scenario of ['unresolved', 'disabled', 'broken']) {
  test(`plan check with ${scenario} findings`, async t => {
    const { store, root } = await fixture(t);
    if (scenario === 'disabled') await store.saveProject({ plan_critic: false }, 'trial');
    const stub = { command: process.execPath, args: [join(import.meta.dirname, 'fixtures/agent.mjs')] };
    await store.writeSettings({ ...await store.readSettings(), model_rules: { plan: { agent: 'claude', model: '' } },
      worker: { worktree_root: join(root, 'trees'), poll_ms: 25, stagger_ms: 0, executables: { claude: stub, codex: stub } } });
    await store.noteAllowance('codex', { percent: 0, checked: Date.now(), source: 'probe' });
    let task = await store.createTask('trial', { title: 'Check the file restriction', request: 'approval-needed contradictory-files' + (scenario === 'broken' ? ' broken-critic' : '') });
    const worker = new Worker(store);
    try {
      await worker.start();
      const deadline = Date.now() + 30000;
      while (!['plan-ready', 'stuck'].includes(task.state) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
        task = await store.getTask(task.id);
      }
      assert.equal(task.state, 'plan-ready', task.needs_you_reason);
      const runs = await store.readRuns(task.id);
      assert.deepEqual(runs.map(r => r.step), scenario === 'unresolved' ? ['plan', 'critic', 'plan'] : scenario === 'disabled' ? ['plan'] : ['plan', 'critic']);
      if (scenario === 'unresolved') {
        assert.equal(runs[1].agent, 'codex');
        assert.equal(runs[1].effort_requested, 'low');
        assert.match(task.plan, /^## Before you approve\n\n- The test needs a second file. — Suggested fix: Allow the test file\./);
        assert.equal(task.plan_findings?.length, 1);
      } else {
        assert.match(task.plan, /^## Outcome/);
      }
    } finally { await worker.stop(); }
  });
}
