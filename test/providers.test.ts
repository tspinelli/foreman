import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { providerState, recordProviderProbe, usableRule } from '../src/worker/providers.ts';
import { Worker } from '../src/worker/index.ts';
import type { Task } from '../src/core/types.ts';

for (const scenario of ['only Claude', 'only Codex', 'Codex signed out', 'Claude above ceiling', 'Codex switched off while queued']) {
  test(scenario + ' takes the task from planning to Ready', async t => {
    const { store, root } = await fixture(t);
    const cli = join(import.meta.dirname, 'fixtures/agent.mjs'), signedOut = join(root, 'signed-out');
    const codex = { command: process.execPath, args: [cli, '--signed-out-file=' + signedOut] };
    const claude = { command: process.execPath, args: [cli] };
    await store.saveProject({ plan_critic: false }, 'trial');
    const queued = scenario.includes('queued'), auth = scenario.includes('signed out');
    const available = scenario === 'only Codex' || scenario.includes('ceiling') ? 'codex' : 'claude';
    if (auth) await writeFile(signedOut, '');
    await writeFile(await store.path('models.json'), JSON.stringify({ agents: {
      claude: [{ id: 'opus' }, { id: 'sonnet' }], codex: [{ id: 'gpt-6.1-sol' }],
    } }));
    await store.writeSettings({ ...await store.readSettings(), providers: {
      codex: { off: scenario === 'only Claude' }, claude: { off: scenario === 'only Codex' },
    }, ceilings: { claude: 80 }, model_rules: {
      plan: { agent: 'claude', model: 'opus' }, execute: { agent: 'codex', model: 'gpt-6.1-sol' },
      review: { agent: 'claude', model: 'opus' },
    }, worker: { worktree_root: join(root, 'trees'), poll_ms: 25, stagger_ms: 0, executables: { claude, codex } } });
    const checked = Date.now();
    await store.noteAllowance('codex', { percent: 0, checked, source: 'probe' });
    if (scenario.includes('ceiling')) await store.noteAllowance('claude', { percent: 90, checked, source: 'run', resets_at: checked + 600000 });
    const worker = new Worker(store, { authGraceMs: 0 });
    let task = await store.createTask('trial', { title: 'Fix the answer', request: (queued ? 'approval-needed ' : '') + 'review-needed' });
    async function waitFor(state: Task['state']) {
      const deadline = Date.now() + 60000;
      do {
        task = await store.getTask(task.id);
        if (task.state === state) return;
        assert.notEqual(task.state, 'stuck', task.needs_you_reason);
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < deadline);
      assert.fail('Expected ' + state + ', saw ' + task.state);
    }
    try {
      await worker.start();
      if (queued) {
        await waitFor('plan-ready');
        while (!await worker.pauseWhenIdle()) await new Promise(resolve => setTimeout(resolve, 25));
        await store.transition(task.id, 'approve');
        assert.equal((await store.getTask(task.id)).state, 'queued');
        await store.writeSettings({ ...await store.readSettings(), providers: { codex: { off: true } } });
        worker.resume();
      }
      await waitFor('ready');
      const runs = await store.readRuns(task.id);
      const review = runs.find(r => r.step === 'review');
      const independence = available === 'claude' ? 'other-model' : 'fresh-session';
      assert.equal(review?.agent, available);
      assert.equal(review?.independence, independence);
      assert.equal(task.gates?.find(g => g.key === 'review')?.independence, independence);
      assert.equal(runs.find(r => r.step === 'code')?.agent, available);
      assert.ok(!(await store.readEvents(task.id)).some(e => e.type === 'limit-paused'));
      if (independence === 'fresh-session') {
        const { prompt } = await store.readRunFiles(task.id, review!.run);
        assert.match(prompt, /Assume this change is wrong until the diff proves otherwise/);
        assert.doesNotMatch(prompt, /Corrected the answer|fixture uses ES modules/);
      }
      if (auth) {
        await worker.stop();
        await rm(signedOut);
        // Review a different patch while the signed-out task's branch is still open.
        task = await store.createTask('trial', { title: 'After sign-in', request: 'Quick fixture review-needed' });
        await worker.start();
        await waitFor('ready');
        assert.equal((await store.readRuns(task.id)).find(r => r.step === 'code')?.agent, 'codex');
      }
    } finally { await worker.stop(); }
  });
}

test('saving settings keeps at least one provider on', async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.writeSettings({ ...await store.readSettings(), providers: {
    claude: { off: true }, codex: { off: true },
  } }), /Keep at least one AI provider switched on/);
});

test('repeated sign-in failures keep the original five-minute deadline', async t => {
  const { store } = await fixture(t);
  const settings = await store.readSettings(), project = await store.getProject('trial');
  const since = Date.now() - 240000;
  await recordProviderProbe(store, settings, 'claude', { installed: true, signed_in: true });
  await recordProviderProbe(store, settings, 'codex', { installed: true, signed_in: false }, since);
  await recordProviderProbe(store, settings, 'codex', { installed: true, signed_in: false });
  const state = await providerState(store, settings);
  const route = (now: number) => usableRule(settings, project, 'code', 'small', { agent: 'codex', model: '' }, state, now);
  const waiting = route(since + 299999), fallback = route(since + 300000);
  assert.ok('wait' in waiting && waiting.wait === since + 300000);
  assert.ok('use' in fallback && fallback.use.agent === 'claude');
});
