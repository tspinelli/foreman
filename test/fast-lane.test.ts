import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Task } from '../src/core/types.ts';
import { Worker } from '../src/worker/index.ts';
import { fastLaneExit } from '../src/worker/config.ts';
import { diffStats } from '../src/worker/git.ts';
import { captureBeforeAfter, screenshotPage } from '../src/worker/screenshot.ts';
import { proposeLaneTightening, reworkReport } from '../src/server/rework.ts';
import { parseLane } from '../src/worker/intake.ts';
import { fixture } from './context-fixture.ts';

for (const scenario of ['ui', 'missing screenshots', 'manifest', 'large', 'untracked', 'full']) {
  test('quick change workflow: ' + scenario, async t => {
    const { store, git, repo, root } = await fixture(t);
    const subdir = scenario === 'ui' ? 'web/src/ui' : '';
    if (subdir) {
      await mkdir(join(repo, subdir), { recursive: true });
      await writeFile(join(repo, subdir, 'page-example.js'), 'export const label = "Before";\n');
    }
    await writeFile(join(repo, 'page.css'), 'main { display: grid; }\n');
    await writeFile(join(repo, 'package.json'), '{}\n');
    git('add', '.'); git('commit', '-qm', 'Demo page');
    await store.writeProject({ ...await store.getProject('trial'), subdir, fast_lane: undefined,
      checks: ['true'], gates: { types: 'true', lint: 'true', tests: 'true' }, plan_critic: false,
      try: [{ name: 'Demo', full: 'demo {port}' }] });
    const cli = { command: process.execPath, args: [join(import.meta.dirname, 'fixtures/agent.mjs')] };
    await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'trees'), poll_ms: 25, stagger_ms: 0, executables: { codex: cli, claude: cli } } });
    await store.noteAllowance('codex', { percent: 0, checked: Date.now(), source: 'probe' });
    let task = await store.createTask('trial', { title: 'Change a label', request: 'Quick fixture ' + scenario, lane: scenario === 'full' ? 'full' : undefined });
    const closed: string[] = [];
    const worker = new Worker(store, { capturePage: (store, _project, task, _command, page) => captureBeforeAfter({
      makeBaseCopy: async () => 'base',
      removeCopy: async copy => { closed.push(copy); },
      startServer: async tree => ({ url: tree + page, stop: async () => { closed.push(tree); } }),
      capture: async url => {
        assert.ok(url.endsWith('/example'));
        if (scenario === 'missing screenshots' && url.startsWith(task.worktree!)) throw new Error('The browser stopped.');
        return Buffer.from(url);
      },
      writeAttachment: (name, image) => store.writeAttachment(task.id, { name, base64: image.toString('base64') }),
    }, task.worktree!, page) });
    try {
      await worker.start();
      const deadline = Date.now() + 60000;
      while (!task.needs_you && Date.now() < deadline) {
        await delay(40);
        task = await store.getTask(task.id);
      }
      const events = await store.readEvents(task.id), runs = await store.readRuns(task.id);
      assert.equal(task.state, scenario === 'missing screenshots' ? 'decision' : 'ready', task.needs_you_reason);
      assert.equal(runs.some(r => r.step === 'plan'), scenario === 'full');
      if (scenario === 'ui' || scenario === 'missing screenshots') {
        assert.equal(task.lane, 'fast');
        assert.deepEqual(runs.map(r => r.step), ['code']);
        assert.deepEqual(task.gates?.map(g => [g.key, g.status]), [['types', 'passed'], ['lint', 'passed'], ['tests', 'passed']]);
        assert.deepEqual(closed, ['base', task.worktree, 'base']);
        if (scenario === 'ui') {
          assert.deepEqual(task.attachments.map(a => a.name).sort(), ['after.png', 'before.png']);
          const ready = events.find(e => e.data.to === 'ready')!;
          t.diagnostic('Stub coding to Ready: ' + (Date.parse(ready.t) - Date.parse(task.started_at!)) + ' ms');
        } else {
          assert.match(events.find(e => e.type === 'screenshots-missing')!.text, /browser stopped/);
          assert.equal((await store.transition(task.id, 'choose', 'Use attached screenshots')).ok, false);
          assert.ok((await store.transition(task.id, 'choose', 'Approve without screenshots')).ok);
          assert.equal((await store.getTask(task.id)).state, 'ready');
        }
      } else {
        assert.equal(task.lane, 'full');
        assert.ok(task.gates?.some(g => g.key === 'check-0'));
        if (scenario !== 'full') {
          assert.ok(events.some(e => e.type === 'lane-changed' && e.text.includes(task.lane_exit!)));
          assert.ok(runs.some(r => r.step === 'review'));
          assert.equal(runs.some(r => r.step === 'security'), scenario === 'manifest');
        }
      }
    } finally { await worker.stop(); }
  });
}

test('diff accounting includes both rename paths and untracked lines without staging', async t => {
  const { git, repo, store } = await fixture(t);
  const base = git('rev-parse', 'HEAD');
  git('mv', 'base.txt', 'renamed.test.ts');
  await writeFile(join(repo, 'another.spec.ts'), 'one\ntwo');
  const task = { base, worktree: repo } as Task;
  const stats = await diffStats(task, '', AbortSignal.timeout(10000));
  assert.equal(stats.ok, true);
  assert.deepEqual(stats.files.map(f => [f.path, f.old_path, f.status, f.added]), [
    ['renamed.test.ts', 'base.txt', 'R', 0], ['another.spec.ts', undefined, 'A', 2],
  ]);
  assert.match(git('status', '--porcelain'), /\?\? another.spec.ts/);
  const project = await store.getProject('trial');
  const modified = (path: string) => ({ ok: true, files: [{ path, status: 'M', added: 1, removed: 1, binary: false }] });
  assert.match(fastLaneExit(project, task, modified('npm-shrinkwrap.json'))!, /dependency/);
  assert.match(fastLaneExit({ ...project, build_gate: { enabled: true, command: 'true' } }, task, modified('Sources/View.swift'))!, /native build input/);
  assert.match(fastLaneExit({ ...project, gates: { sensitive: ['base.txt'] } }, task, stats)!, /sensitive/);
  assert.equal(fastLaneExit({ ...project, fast_lane: { files: 2, lines: 2 } }, task, stats), undefined);
  assert.match(fastLaneExit({ ...project, fast_lane: { files: 1 } }, task, stats)!, /2 changed files/);
  assert.match(fastLaneExit(project, task, { ok: false, files: [] })!, /measure/);
  await writeFile(join(repo, 'another.spec.ts'), Buffer.from([0]));
  assert.match(fastLaneExit(project, task, await diffStats(task, '', AbortSignal.timeout(10000)))!, /binary/);
  assert.equal(screenshotPage(['src/ui/page-demo.js', 'test/demo.test.ts'], '//elsewhere'), '/demo');
  assert.equal(screenshotPage(['src/model.ts', 'style.css']), undefined);
  assert.deepEqual(parseLane('quick: backlog: change this'), { lane: 'fast', backlog: true, text: 'change this' });
  assert.deepEqual(parseLane('later full: change this'), { lane: 'full', backlog: true, text: 'change this' });
});

test('rework separates queue time from coding and counts a subsequent full-lane retry once', () => {
  const at = (minute: number) => new Date(minute * 60000).toISOString();
  const event = (n: number, type: string, data = {}) => ({ t: at(n), type, data, text: '' });
  const task = { id: 'trial-0001', project: 'trial', title: 'Label', created: at(0), lane: 'full', lane_exit: 'Large retry', undone: { by: 'trial-0003', commit: 'a'.repeat(40) } } as Task;
  const events = [event(2, 'run-started'), event(5, 'ready'), event(7, 'queued', { from: 'ready' }), event(8, 'lane-changed')];
  const report = reworkReport([{ task, events }, { task: { ...task, title: 'Fix again: Label', created: at(6), undone: undefined }, events: [event(9, 'ready')] }], 0, Date.parse(at(10)), 1, new Map());
  assert.deepEqual(report.fast_lane, { tasks: 1, left: 1, reopened: 1, undone: 1, other_reopen_rate: 0, median_start_to_ready_minutes: 3, median_queue_minutes: 2 });
});

test('the hourly pass drafts tighter limits once after enough quick tasks need rework', async t => {
  const { store } = await fixture(t);
  await store.saveProject({ fast_lane: { lines: 30, files: 3 } }, 'trial');
  const now = new Date();
  const record = async (lane: 'fast' | 'full', title: string, reopened = false) => {
    const task = await store.createTask('trial', { title, request: title, lane });
    await store.appendEvent(task.id, { t: now.toISOString(), type: 'ready', text: 'Ready for review.', data: { to: 'ready' } });
    if (reopened) await store.appendEvent(task.id, { t: now.toISOString(), type: 'queued', text: 'Queued the requested changes.', data: { from: 'ready', to: 'queued' } });
  };
  await record('full', 'Full comparison');
  for (let i = 0; i < 4; i++) await record('fast', 'Quick ' + i, i < 2);
  const proposals = async () => (await store.listTasks('trial')).filter(t => t.title.startsWith('Tighten quick-change'));
  await proposeLaneTightening(store, 'trial', now);
  assert.equal((await proposals()).length, 0);
  await record('fast', 'Fifth quick change');
  await proposeLaneTightening(store, 'trial', now);
  await proposeLaneTightening(store, 'trial', now);
  const drafts = await proposals();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].backlog, true);
  assert.match(drafts[0].request, /2 of 5.*15 changed lines and 2 files/);
});
