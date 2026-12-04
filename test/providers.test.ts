import test from 'node:test';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { allowanceLine } from '../src/worker/allowance-wait.ts';
import { providerLevels } from '../src/worker/provider-levels.ts';
import { providerState, recordProviderProbe, usableRule, type ProviderState } from '../src/worker/providers.ts';
import { capacityFallback } from '../src/worker/capacity-fallback.ts';
import { Worker } from '../src/worker/index.ts';
import type { Project, Settings, Task } from '../src/core/types.ts';

test('capacity fallback requires an available model from the other provider in the project table', () => {
  const codex = { agent: 'codex', model: 'gpt-6.1-sol' } as const;
  const claude = { agent: 'claude', model: 'sonnet' } as const;
  const globalClaude = { agent: 'claude', model: 'opus', effort: 'low' } as const;
  const settings = { model_rules: { plan: globalClaude } } as Settings;
  const project = { model_rules: { execute: codex } } as Project;
  const task = { worker: { epoch: 'run', spent_ms: 0, tokens: 0, capacity_fallback: true }, size: 'small' } as Task;
  const available = { on: true, usable: true, why: 'Available' };
  const state: ProviderState = { codex: available, claude: available };
  const withClaude = { ...project, model_rules: { ...project.model_rules, plan: claude } };
  const choose = (scope: Project = withClaude, providers = state) => capacityFallback(task, settings, scope, 'code', task.size, codex, providers);
  const alternate = choose();
  assert.ok(alternate && 'use' in alternate);
  assert.deepEqual(alternate.use, claude);
  const global = choose(project);
  assert.ok(global && 'use' in global);
  assert.deepEqual(global.use, globalClaude);
  for (const status of [{ problem: 'off' as const }, { atCapacity: true }]) {
    const blocked = choose(withClaude, { ...state, claude: { ...available, ...status } });
    assert.ok(blocked && 'stuck' in blocked);
    assert.match(blocked.stuck, /currently unavailable/);
  }
  assert.equal(capacityFallback({ ...task, worker: undefined }, settings, withClaude, 'code', task.size, codex, state), undefined);
});

for (const scenario of ['only Claude', 'only Codex', 'Codex signed out', 'Codex switched off while queued']) {
  test(scenario + ' takes the task from planning to Ready', async t => {
    const { store, root } = await fixture(t);
    const cli = join(import.meta.dirname, 'fixtures/agent.mjs'), signedOut = join(root, 'signed-out');
    const codex = { command: process.execPath, args: [cli, '--signed-out-file=' + signedOut] };
    const claude = { command: process.execPath, args: [cli] };
    await store.saveProject({ plan_critic: false }, 'trial');
    const queued = scenario.includes('queued'), auth = scenario.includes('signed out');
    const available = scenario === 'only Codex' ? 'codex' : 'claude';
    if (auth) await writeFile(signedOut, '');
    await writeFile(await store.path('models.json'), JSON.stringify({ agents: {
      claude: [{ id: 'opus' }, { id: 'sonnet' }], codex: [{ id: 'gpt-6.1-sol' }],
    } }));
    await store.writeSettings({ ...await store.readSettings(), providers: {
      codex: { off: scenario === 'only Claude' }, claude: { off: scenario === 'only Codex' },
    }, model_rules: {
      plan: { agent: 'claude', model: 'opus' }, execute: { agent: 'codex', model: 'gpt-6.1-sol' },
      review: { agent: 'claude', model: 'opus' },
    }, worker: { worktree_root: join(root, 'trees'), poll_ms: 25, stagger_ms: 0, executables: { claude, codex } } });
    const checked = Date.now();
    await store.noteAllowance('codex', { percent: 0, checked, source: 'probe' });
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

test('allowance waits keep the chosen model while subscription limits still route away', async t => {
  const { store } = await fixture(t);
  const settings = { ...await store.readSettings(), ceilings: { claude: 80 } }, project = await store.getProject('trial');
  const checked = Date.now(), resets_at = checked + 600000;
  const reading = { percent: 92, checked, source: 'probe' as const };
  const why = `Codex has used 92% of its allowance (your limit is 90%). New Codex steps wait until it resets at ${new Date(resets_at).toLocaleString()}.`;
  assert.deepEqual(allowanceLine(settings, { ...reading, resets_at }, 'codex', checked), { until: resets_at, why });
  const recheck = checked + 3600000;
  const wait = allowanceLine(settings, reading, 'codex', checked);
  assert.equal(wait?.until, recheck);
  assert.ok(wait?.why.endsWith(`Foreman checks again at ${new Date(recheck).toLocaleString()}.`));
  assert.equal(allowanceLine(settings, reading, 'codex', recheck), undefined);
  assert.equal(allowanceLine(settings, { ...reading, percent: 89 }, 'codex', checked), undefined);

  for (const agent of ['codex', 'claude'] as const) await recordProviderProbe(store, settings, agent, { installed: true, signed_in: true });
  await store.noteAllowance('codex', { ...reading, resets_at });
  await store.noteAllowance('claude', { ...reading, source: 'run', resets_at });
  const state = await providerState(store, settings);
  assert.equal(state.codex.why, why);
  for (const agent of ['codex', 'claude'] as const) {
    const rule = { agent, model: '' };
    assert.deepEqual(usableRule(settings, project, 'code', 'small', rule, state), { use: rule });
  }
  const turn = (await providerLevels(store)).start('codex');
  assert.ok(turn);
  await turn({ limit: { until: resets_at } });
  const limited = await providerState(store, settings);
  assert.equal(limited.codex.problem, 'limit');
  const fallback = usableRule(settings, project, 'code', 'small', { agent: 'codex', model: '' }, limited);
  assert.ok('use' in fallback && fallback.use.agent === 'claude');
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
