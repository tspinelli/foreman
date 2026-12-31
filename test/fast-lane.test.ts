import { taskNotices } from '../src/core/task-notices.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Task } from '../src/core/types.ts';
import { Worker } from '../src/worker/index.ts';
import { directOwnerFix, ownerRevisionNeedsPlan } from '../src/worker/fix-again.ts';
import { fastLaneExit } from '../src/worker/config.ts';
import { diffStats } from '../src/worker/git.ts';
import { PROBLEM_KINDS, type PageProblem } from '../src/worker/page-problems.ts';
import { savePageCheckVerdict } from '../src/server/page-check.ts';
import { checkPages, checkedPages, readRouteTable, runPageCheck } from '../src/worker/screenshot.ts';
import { proposeLaneTightening, reworkReport } from '../src/server/rework.ts';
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
    const opened: string[] = [];
    const worker = new Worker(store, { capturePage: async (_store, _project, _task, _command, side, _temp, _signal, visit) => {
      opened.push(side);
      await visit({ speed: async () => undefined, tree: repo, problems: () => [], tasks: async () => [], capture: async (path, width, theme) => {
        assert.equal(path, scenario === 'ui' ? '/' : '/example');
        if (scenario === 'missing screenshots' && side === 'after' && width === 1920 && theme === 'dark') throw new Error('The browser stopped.');
        return Buffer.from(side + path);
      } });
    } });
    try {
      await worker.start();
      const waitForOwner = async () => {
        const deadline = Date.now() + 60000;
        while (!task.needs_you && Date.now() < deadline) {
          await delay(40);
          task = await store.getTask(task.id);
        }
      };
      await waitForOwner();
      if (scenario === 'full') {
        assert.equal(task.state, 'plan-ready', task.needs_you_reason);
        const approved = await store.transition(task.id, 'approve');
        assert.ok(approved.ok);
        task = approved.task;
        await waitForOwner();
      }
      const events = await store.readEvents(task.id), runs = await store.readRuns(task.id);
      assert.equal(task.state, 'ready', task.needs_you_reason);
      if (scenario === 'ui' || scenario === 'full') assert.deepEqual(task.change_size, { lines: 2, files: 1 });
      assert.equal(runs.some(r => r.step === 'plan'), scenario === 'full');
      if (scenario === 'ui' || scenario === 'missing screenshots') {
        assert.equal(task.lane, 'fast');
        assert.deepEqual(runs.map(r => r.step), ['code']);
        assert.deepEqual(task.gates?.map(g => [g.key, g.status]), [
          ['types', 'passed'], ['lint', 'passed'], ['tests', 'passed'],
          ...(scenario === 'missing screenshots' ? [['layout', 'skipped']] : []),
        ]);
        assert.deepEqual(opened, scenario === 'ui' ? ['before', 'after'] : ['before', 'after', 'before', 'after']);
        if (scenario === 'ui') {
          const names = [1280, 390, 768, 1920].flatMap(width => ['light', 'dark'].flatMap(theme =>
            ['before', 'after'].map(side => `page-path.0-${width}-${theme}-${side}.png`)));
          assert.deepEqual(task.attachments.map(a => a.name).sort(), names.sort());
          const ready = events.find(e => e.data.to === 'ready')!;
          t.diagnostic('Stub coding to Ready: ' + (Date.parse(ready.t) - Date.parse(task.started_at!)) + ' ms');
        } else {
          assert.match(task.gates?.find(g => g.key === 'layout')?.detail ?? '', /^Warning: .*The browser stopped.*Check them in Try it\./);
          assert.match(events.find(e => e.type === 'page-check')!.text, /Page check did not finish: these pages were not checked: \/example\. The browser stopped/);
          assert.deepEqual(task.page_check?.unchecked, ['/example']);
          assert.equal(task.page_check?.screenshots.length, 15);
          assert.equal(task.page_check?.views, undefined);
          assert.ok(task.page_check?.own_screen && task.check_steps?.some(step => step.includes('your display')));
        }
      } else {
        assert.equal(task.lane, 'full');
        if (scenario === 'full' || scenario === 'large') assert.deepEqual(opened, ['before', 'after']);
        assert.ok(task.gates?.some(g => g.key === 'check-0'));
        if (scenario !== 'full') {
          assert.ok(events.some(e => e.type === 'lane-changed' && e.text.includes(task.lane_exit!)));
          assert.ok(runs.some(r => r.step === 'review'));
          assert.equal(runs.some(r => r.step === 'security'), scenario === 'manifest');
        }
      }
      if (scenario === 'ui' || scenario === 'full' || scenario === 'large') {
        const reopened = await store.transition(task.id, 'request-changes', 'Keep the update and add a comment.');
        assert.ok(reopened.ok);
        task = reopened.task;
        assert.equal(task.lane, 'full');
        if (scenario === 'full') {
          await waitForOwner();
          assert.equal(task.state, 'plan-ready', task.needs_you_reason);
          assert.match(task.plan, /## Root cause\npage\.css:1/);
          const approved = await store.transition(task.id, 'approve');
          assert.ok(approved.ok);
          task = approved.task;
        }
        await waitForOwner();
        assert.equal(task.state, 'ready', task.needs_you_reason);
        const file = scenario === 'ui' ? `${subdir}/page-example.js` : 'page.css';
        assert.equal(git('-C', task.worktree!, 'diff', '--numstat', task.base!, 'HEAD'), `${scenario === 'large' ? 42 : 2}\t1\t${file}`);
        if (scenario !== 'large') assert.deepEqual(task.change_size, { lines: 2, files: 1 });
        const attempts = await store.readRuns(task.id);
        assert.equal(attempts.filter(run => run.step === 'plan').length, scenario === 'full' ? 2 : 0);
        const revised = attempts.filter(run => run.step === 'code').at(-1)!;
        const { prompt } = await store.readRunFiles(task.id, revised.run);
        assert.match(prompt, /Owner notes:\nKeep the update and add a comment\./);
        if (scenario === 'ui') {
          const note = 'Please give me a plan for the missing comment.';
          const planned = await store.transition(task.id, 'request-changes', note);
          assert.ok(planned.ok);
          task = planned.task;
          await waitForOwner();
          assert.equal(task.state, 'stuck', task.needs_you_reason);
          assert.match(task.needs_you_reason, /^Fix again plan has no root cause/);
          assert.equal(task.plan, '');
          assert.equal((await store.transition(task.id, 'approve')).ok, false);
          const plannedRuns = await store.readRuns(task.id);
          assert.deepEqual(plannedRuns.map(run => run.step).filter(step => step === 'code' || step === 'plan'), ['code', 'code', 'plan']);
          const { prompt: planPrompt } = await store.readRunFiles(task.id, plannedRuns.at(-1)!.run);
          assert.ok(planPrompt.includes('Attempt: ' + task.id + ' attempt 1'));
          assert.match(planPrompt, /page-example.js/);
          assert.ok(planPrompt.includes('Owner feedback: ' + note));
          const retry = await store.transition(task.id, 'retry', 'Check the missing comment.');
          assert.ok(retry.ok);
          task = retry.task;
          await waitForOwner();
          assert.equal(task.state, 'plan-ready', task.needs_you_reason);
          assert.match(task.plan, /## Root cause\npage-example\.js:1/);
          assert.match(task.plan, /## Earlier attempts/);
        }
      }
    } finally { await worker.stop(); }
  });
}

test('owner revision routing distinguishes manual approval and notes that require planning', async t => {
  const { store } = await fixture(t);
  const project = { ...await store.getProject('trial'), fast_lane: undefined };
  const revision = (note: string) => ({
    t: '', type: 'queued', text: '', data: { action: 'request-changes', from: 'ready', note },
  });
  const wording = revision('Change the login button label to Sign in');
  assert.equal(directOwnerFix(project, [{ ...wording, type: 'queued', data: { action: 'plan-ready' } }], wording), true);
  assert.equal(directOwnerFix(project, [{ ...wording, type: 'approved', data: { action: 'approve' } }], wording), false);
  for (const note of [
    'Please give me a plan', 'I want a detailed plan', 'Please plan these changes', 'I would like a plan',
    'Add a native Swift view', 'Add a native Android activity', 'Add an iOS app extension',
    'Change the Android manifest', 'Update package.json', 'Edit src/auth/session.ts',
  ]) assert.equal(ownerRevisionNeedsPlan(project, revision(note)), true, note);
});

test('page checks read mapped routes from the task copy and use each demo’s own ids', async t => {
  const { pageFiles, pagePaths, ownScreenFiles, pageActions } = await import('../src/ui/routes.js');
  const table = await readRouteTable(join(import.meta.dirname, '..'));
  assert.deepEqual(table, { pageFiles, pagePaths, ownScreenFiles, pageActions });
  const files = ['context', 'board', 'release', 'notes'].map(name => 'src/ui/page-' + name + '.js');
  assert.deepEqual(checkedPages([...files, 'src/core/task.ts'], '//elsewhere', table), ['context', 'home', 'release', 'notes']);
  assert.deepEqual(checkedPages(['src/ui/app.js'], undefined, table), ['home', 'project', 'task']);
  assert.deepEqual(checkedPages(['test/page.test.ts'], '/', table), []);

  const { repo, git, store, root } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Add a page', request: 'Show birds.' });
  const base = git('rev-parse', 'HEAD');
  await store.writeAttachment(task.id, { name: 'page-birds-1280-light-before.png', base64: Buffer.from('owner image').toString('base64') });
  git('switch', '-qc', 'task');
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await writeFile(join(repo, 'src/ui/page-birds.js'), 'export const birds = true;');
  await writeFile(join(repo, 'src/ui/routes.js'), [
    'throw new Error("Never execute task code in the worker");',
    'export const pageFiles = {\n  "src/ui/page-birds.js": "birds"\n};',
    'export const pagePaths = {\n  "birds": "/p/{project}/birds?task={task}"\n};',
    'export const ownScreenFiles = {\n  "src/ui/page-birds.js": true\n};',
  ].join('\n'));
  git('add', '.'); git('commit', '-qm', 'Add a new route');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo {port}' }] };
  const input = { ...await store.getTask(task.id), base, worktree: repo };
  const link = { selector: '#nav>a', label: 'Board', element: 'a "Board"', message: 'Touch target smaller than 44px', rule: 'touch-target', shared: true };
  const check = await runPageCheck(store, project, input, new AbortController().signal, async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
    const tasks = [{ project: 'guide', id: 'guide-1' }];
    if (side === 'after') tasks.push({ project: 'atlas', id: 'atlas-1' });
    let showLayout = false;
    await visit({ speed: async () => undefined, tree: side === 'before' ? root : repo, problems: () => [], tasks: async () => tasks,
      capture: async (path, width, theme) => {
        showLayout = width === 390 && theme === 'dark' && (side === 'after' || path === '/');
        return Buffer.from(path);
      }, layout: () => showLayout ? [link] : [] });
  });
  assert.deepEqual(check?.screenshots.map(s => [s.path, s.width, s.theme]), ['/p/guide/birds?task=guide-1', '/p/atlas/birds?task=atlas-1']
    .flatMap(path => [1280, 390, 768, 1920].flatMap(width => ['light', 'dark'].map(theme => [path, width, theme]))));
  assert.equal(check?.screenshots[0].name, 'page-birds-1280-light-before-2.png');
  assert.equal((await store.readAttachment(task.id, 'page-birds-1280-light-before.png')).toString(), 'owner image');
  assert.ok(check?.own_screen && !check.incomplete && check.notes.some(note => note.startsWith('New page: no before')));
  assert.deepEqual(check?.layout?.existing.map(finding => [finding.page, finding.width, finding.theme, finding.element]),
    [['/p/atlas/birds?task=atlas-1', 390, 'dark', link.element]]);
  assert.deepEqual(check?.layout?.added, []);

  // A check-only retry keeps the gate but rebuilds the worker without layout_fix.
  const retryTask: typeof input = { ...input,
    worker: { epoch: 'retry', spent_ms: 0, tokens: 0 },
    gates: [{ key: 'layout', name: 'Page layout', why: '', status: 'pending', rounds: 1, detail: '' }],
    page_check: { ...check, pages: ['/example'],
      screenshots: [{ page: '/example', path: '/example', side: 'after', name: 'example.png' }],
      layout: { existing: [], uncompared: [], added: [{ ...link, page: '/example', width: 390, theme: 'dark' }] } },
  };
  const retry = await checkPages(store, project, retryTask, new AbortController().signal, async update => update(retryTask), async () => {},
  async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
    let failing = false;
    await visit({ tree: repo, speed: async () => undefined, problems: () => [], tasks: async () => [{ project: 'guide', id: 'guide-1' }],
      capture: async path => { failing = side === 'after' && path === '/example'; return Buffer.from(path); },
      layout: () => failing ? [link] : [] });
  });
  assert.deepEqual(retry.task.page_check?.pages, ['birds', '/example']);
  assert.ok(retry.stop);
  assert.equal(retry.task.gates?.[0].rounds, 1);
  assert.equal(retry.task.worker?.pending_fix, undefined);
  assert.deepEqual(await readdir(await store.path('cache', 'page-check')), []);

  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const failed = await runPageCheck(store, project, input, new AbortController().signal, async (_s, _p, _t, _c, side, _dir, signal, visit) => {
    if (side === 'before') {
      t.mock.timers.tick(60_000);
      await visit({ speed: async () => undefined, tree: root, problems: () => [],
        tasks: async () => [{ project: 'guide', id: 'guide-1' }], capture: async path => Buffer.from(path) });
      return;
    }
    t.mock.timers.tick(109_999);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    signal.throwIfAborted();
  });
  assert.ok(failed?.incomplete);
  assert.deepEqual(failed.unchecked, ['birds']);
  assert.equal(failed.screenshots.length, 8);
  assert.equal(failed.views, undefined);
  assert.equal(failed.duration_ms, 170_000);
  assert.ok(failed.notes.includes('Page check did not finish: these pages were not checked: birds. The deadline expired.'));
});

test('page check leaves no result, layout gate or message without a Try it port command', async t => {
  const { store, git, repo } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Check usage', request: 'Check the page.' });
  const input = { ...task, base: git('rev-parse', 'HEAD'), worktree: repo };
  await writeFile(join(repo, 'usage.html'), '<h1>Usage</h1>');
  git('add', 'usage.html');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo --local' }] };
  const result = await checkPages(store, project, input, new AbortController().signal,
    async () => assert.fail('Saved a page check'), async () => assert.fail('Posted a page check event'),
    async () => assert.fail('Opened a demo'));
  assert.deepEqual(result, { task: input, stop: undefined });
});

test('page check compares problems on both copies', async t => {
  const { store, git, repo } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Check usage', request: 'Check the page.' });
  const input = { ...task, base: git('rev-parse', 'HEAD'), worktree: repo };
  await writeFile(join(repo, 'usage.html'), '<h1>Usage</h1>');
  git('add', 'usage.html');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo {port}' }] };
  const extra: PageProblem[] = [
    { kind: 'exception', text: 'TypeError: this.paintBreakdown is not a function' },
    { kind: 'request', text: '404 /api/x' },
    { kind: 'heading', text: 'No page heading (h1) after loading' },
  ];
  const result = await checkPages(store, project, input, new AbortController().signal,
    update => store.updateTask(task.id, update), async () => {}, async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
    const location = side === 'before' ? '4398/app.js:1:2' : '4399/app.js:3:4';
    const problems: PageProblem[] = [{ kind: 'exception', text: 'Error at http://127.0.0.1:' + location }];
    if (side === 'after') problems.push(...extra);
    await visit({ speed: async () => undefined, tree: repo, tasks: async () => [], capture: async () => Buffer.from('image'), problems: () => problems });
  });
  assert.equal(result.stop, undefined);
  const check = result.task.page_check;
  assert.ok(check && !check.incomplete);
  assert.deepEqual(check.would_block, extra.map(p => '/: ' + p.text));
  assert.equal(check.notes.filter(note => note.startsWith('Already on the base copy: /: Error at')).length, 1);
  assert.deepEqual(check.problems?.map(p => p.side), ['before', 'after', 'after', 'after', 'after']);
  assert.ok(check.problems?.every(p => p.page === '/' && PROBLEM_KINDS.includes(p.kind)));
  await store.updateTask(task.id, current => ({ ...current, page_check: check }));
  const item = check.would_block[0];
  await savePageCheckVerdict(store, task.id, { item, verdict: 'real' });
  await assert.rejects(savePageCheckVerdict(store, task.id, { item: 'unknown', verdict: 'false' }), /Choose a problem/);
  await assert.rejects(savePageCheckVerdict(store, task.id, { item, verdict: 'unknown' }), /Choose Real fault/);
  assert.deepEqual((await store.getTask(task.id)).page_check?.verdicts, { [item]: 'real' });
});

test('page check reports persistent loading on the base copy and continues to other pages', async t => {
  const { PageStillLoading } = await import('../src/worker/devtools.ts');
  const { store, git, repo } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Check loading', request: 'Check tickets and settings.' });
  const source = 'src/ui/routes.js';
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  const routes = [
    'export const pageFiles = {\n  "src/ui/routes.js": "tickets", "src/ui/settings.js": "settings"\n};',
    'export const pagePaths = {\n  "tickets": "/tickets", "settings": "/settings"\n};',
    'export const ownScreenFiles = {\n};',
    'export const pageActions = {\n  "tickets": {"label":"Start these","pick":"input","count":2,"press":"button"}\n};',
  ].join('\n');
  await writeFile(join(repo, source), routes);
  git('add', source); git('commit', '-qm', 'Map demo routes');
  const input = { ...task, base: git('rev-parse', 'HEAD'), worktree: repo };
  await writeFile(join(repo, source), routes + '\n');
  await writeFile(join(repo, 'src/ui/settings.js'), 'export const settings = true;');
  git('add', source, 'src/ui/settings.js');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo {port}' }] };
  const pressed: string[] = [];
  const reason = 'The page still showed “Loading…” after 10 seconds.';
  const check = await runPageCheck(store, project, input, new AbortController().signal, async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
    await visit({ tree: repo, tasks: async () => [], speed: async () => undefined, problems: () => [],
      capture: async path => {
        if (side === 'before' && path === '/tickets') throw new PageStillLoading(reason);
        return Buffer.from('image');
      },
      press: async () => { pressed.push(side); return 'pressed'; },
    });
  });
  assert.ok(check?.incomplete);
  assert.deepEqual(check.unchecked, ['tickets']);
  assert.ok(check.notes.includes('Page check did not finish: could not check /tickets on the base copy. ' + reason));
  assert.equal(check.screenshots.filter(s => s.side === 'before' && s.page === 'tickets').length, 0);
  assert.equal(check.screenshots.filter(s => s.side === 'before' && s.page === 'settings').length, 8);
  assert.equal(check.screenshots.filter(s => s.side === 'after' && s.page === 'tickets').length, 8);
  assert.deepEqual(pressed, ['after']);
});

test('page check presses mapped actions after capture and compares their problems in trial mode', async t => {
  const { store, git, repo, root } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Check backlog actions', request: 'Check Start these.' });
  const input = { ...task, base: git('rev-parse', 'HEAD'), worktree: repo };
  const routes = [
    'export const pageFiles = {\n  "src/ui/routes.js": "tickets"\n};',
    'export const pagePaths = {\n  "tickets": "/p/{project}/tickets"\n};',
    'export const ownScreenFiles = {\n};',
  ].join('\n');
  const actions = '\nexport const pageActions = {\n  "tickets": {"label":"Start these","pick":"[data-batch-pick]","count":2,"press":"#queue-start button"}\n};';
  await mkdir(join(root, 'src/ui'), { recursive: true });
  await mkdir(join(repo, 'src/ui'), { recursive: true });
  await writeFile(join(root, 'src/ui/routes.js'), routes);
  await writeFile(join(repo, 'src/ui/routes.js'), routes + actions);
  git('add', 'src/ui/routes.js');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo {port}' }] };
  const path = '/p/atlas/tickets', failed = '404 /api/projects/atlas/start-selection';
  const pressed: string[] = [];
  const result = await checkPages(store, project, input, new AbortController().signal,
    update => store.updateTask(task.id, update), async () => {}, async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
    let captures = 0;
    const problems: PageProblem[] = [];
    await visit({ tree: side === 'before' ? root : repo, tasks: async () => [{ project: 'atlas', id: 'atlas-1' }], speed: async () => undefined,
      capture: async () => { captures++; return Buffer.from('image'); }, problems: () => problems.splice(0),
      press: async expression => {
        assert.equal(captures, side === 'before' ? 10 : 9);
        assert.ok(expression.includes('"#queue-start button"'));
        pressed.push(side);
        if (side === 'before') return 'too-few';
        problems.push({ kind: 'request', text: failed });
        return 'pressed';
      } });
  });
  assert.equal(result.stop, undefined);
  const check = result.task.page_check;
  assert.ok(check && !check.incomplete);
  assert.deepEqual(pressed, ['before', 'after']);
  assert.deepEqual(check.would_block, [path + ': After pressing Start these: ' + failed]);
  assert.ok(check.notes.includes(`Could not press Start these on ${path} on the base copy: fewer than 2 items to pick.`));
});

test('page speed compares only matching data on idle copies and never blocks', async t => {
  const { store, git, repo } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Check speed', request: 'Time the page.' });
  const input = { ...task, base: git('rev-parse', 'HEAD'), worktree: repo };
  await writeFile(join(repo, 'usage.html'), '<h1>Usage</h1>');
  git('add', 'usage.html');
  const project = { ...await store.getProject('trial'), try: [{ name: 'Demo', full: 'demo {port}' }] };
  async function measure(after: number, idle = 45, data = 'same') {
    const result = await checkPages(store, project, input, new AbortController().signal,
      update => store.updateTask(task.id, update), async () => {}, async (_s, _p, _t, _c, side, _dir, _signal, visit) => {
      let captures = 0;
      await visit({ tree: repo, problems: () => [], capture: async () => { captures++; return Buffer.from('image'); },
        speed: async () => {
          assert.ok(captures === 0 || captures === 1);
          const frames = side === 'before' ? (captures ? 100 : 45) : (captures ? after : idle);
          return { frames, longest_ms: 40, long_tasks: 1 };
        },
        tasks: async () => {
          if (side === 'after' && data === 'unavailable') throw new Error('Unavailable');
          return [{ project: 'trial', id: 'trial-1', state: side === 'before' ? 'same' : data, title: 'Demo' }];
        },
      });
    });
    assert.equal(result.stop, undefined);
    const check = result.task.page_check;
    assert.ok(check && !check.incomplete);
    assert.deepEqual(check.speed?.map(s => [s.side, s.frames, s.longest_ms, s.long_tasks, s.idle_frames]),
      [['before', 100, 40, 1, 45], ['after', after, 40, 1, idle]]);
    return [check.would_block, check.notes];
  }
  assert.deepEqual(await measure(49), [['/: Speed at rest fell from 100 to 49 frames in 3 seconds'], []]);
  assert.deepEqual(await measure(50), [[], []]);
  assert.deepEqual(await measure(10, 44, 'different'), [[], [
    'Speed not measured: the Mac was too busy to time pages fairly (the blank page drew 44 frames in 3 seconds, fewer than 45).',
    'The two demo copies hold different task data, which can change the screenshots.',
  ]]);
  assert.deepEqual(await measure(10, 45, 'different'), [[], ['Speed not compared: the two copies hold different data.']]);
  assert.deepEqual(await measure(10, 45, 'unavailable'), [[], ['Speed not compared: could not confirm the two copies hold the same data.']]);
});

test('either saved screenshot decision moves an older task to Ready', async t => {
  const { store } = await fixture(t);
  const choices = ['Use attached screenshots', 'Approve without screenshots'].map(label => ({ label, effect: 'Finish the check.' }));
  for (const choice of choices) {
    const task = await store.createTask('trial', { title: 'Review screenshots', request: 'Check the page.' });
    await store.updateTask(task.id, current => ({ ...current, state: 'decision', needs_you: true,
      screenshots_missing: 'Capture failed.', decision: { report: 'Capture failed.', choices } }));
    const result = await store.transition(task.id, 'choose', choice.label);
    assert.ok(result.ok);
    assert.equal(result.task.state, 'ready');
    assert.equal(result.task.screenshots_missing, undefined);
  }
});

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
  assert.deepEqual(stats.files.map(f => f.removed), [0, 0]);
  assert.deepEqual(stats.files.map(f => f.binary), [false, false]);
  assert.match(git('status', '--porcelain'), /\?\? another.spec.ts/);
  const project = await store.getProject('trial');
  const modified = (path: string) => ({ ok: true, files: [{ path, status: 'M', added: 1, removed: 1, binary: false }] });
  assert.match(fastLaneExit(project, task, modified('npm-shrinkwrap.json'))!, /dependency/);
  assert.match(fastLaneExit({ ...project, build_gate: { enabled: true, command: 'true' } }, task, modified('Sources/View.swift'))!, /native build input/);
  assert.equal(fastLaneExit({ ...project, gates: { sensitive: ['base.txt'] } }, task, stats), 'A sensitive file changed: base.txt');
  assert.equal(fastLaneExit({ ...project, gates: { sensitive: ['renamed.test.ts'] } }, task, stats), 'A sensitive file changed: renamed.test.ts');
  assert.equal(fastLaneExit({ ...project, fast_lane: { files: 2, lines: 2 } }, task, stats), undefined);
  assert.match(fastLaneExit({ ...project, fast_lane: { files: 1 } }, task, stats)!, /2 changed files/);
  assert.equal(fastLaneExit({ ...project, fast_lane: { lines: 1 } }, task, stats), '2 changed lines exceed the limit of 1');
  assert.match(fastLaneExit(project, task, { ok: false, files: [] })!, /measure/);
  await writeFile(join(repo, 'another.spec.ts'), Buffer.from([0]));
  assert.match(fastLaneExit(project, task, await diffStats(task, '', AbortSignal.timeout(10000)))!, /binary/);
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
  for (const evidence of ['nine quick changes', 'ambiguous notes', 'undos only', 'nine sized', 'equal averages', 'larger same-symptom reopens']) {
    await t.test(evidence, async t => {
      const { store } = await fixture(t);
      await store.saveProject({ fast_lane: { lines: 30, files: 3 } }, 'trial');
      const readyAt = new Date(Date.now() - 1000).toISOString();
      const record = async (lane: 'fast' | 'full', title: string, change_size?: Task['change_size']) => {
        const { id } = await store.createTask('trial', { title, request: 'Keep alignment.', lane });
        if (change_size) await store.updateTask(id, task => ({ ...task, change_size }));
        await store.appendEvent(id, { t: readyAt, type: 'ready', text: 'Ready for review.', data: { to: 'ready' } });
        return id;
      };
      const reopen = (id: string, note?: string, text = 'Queued the task with your requested changes.') =>
        store.appendEvent(id, { t: new Date().toISOString(), type: 'queued', text, data: { from: 'ready', to: 'queued', note } });
      await reopen(await record('full', 'Header appearance'), 'Unclear request about header alignment.');
      const count = evidence === 'nine quick changes' ? 9 : 10;
      for (let i = 0; i < count; i++) {
        const title = 'Header requested changes ' + i;
        const lines = i < 2 && evidence !== 'equal averages' ? 20 + 2 * i : 10;
        const id = await record('fast', title, evidence === 'nine sized' && i === 9 ? undefined : { lines, files: i < 2 ? 2 + i : 1 });
        if (i >= 2) continue;
        if (evidence === 'ambiguous notes') {
          for (const note of ['Unclear request about header alignment.', '  ', 'Header header looks wrong.', undefined]) await reopen(id, note);
          await reopen(id, '', 'Header alignment is off.');
        } else if (evidence === 'undos only') {
          await store.updateTask(id, task => ({ ...task, undone: { by: 'trial-0099', commit: 'a'.repeat(40) } }));
        } else if (i === 0) {
          await reopen(id, 'Header alignment is off.');
        } else {
          await store.createTask('trial', { title: 'Fix again: ' + title, request: `Header alignment slipped.\n\nThis came back after ${id} ("${title}") was done.\n\nKeep alignment.` });
        }
      }
      const now = new Date();
      await proposeLaneTightening(store, 'trial', now);
      await proposeLaneTightening(store, 'trial', now);
      const drafts = (await taskNotices(store)).map(row => row.input).filter(t => t.title.startsWith('Tighten quick-change'));
      const qualifies = evidence === 'larger same-symptom reopens';
      assert.equal(drafts.length, qualifies ? 1 : 0);
      if (!qualifies) return;
      assert.equal(drafts[0].backlog, true);
      const sentences = drafts[0].request.split(/(?<=\.) /);
      assert.deepEqual(sentences.slice(0, 2), [
        'Among tasks first ready in the last seven days, 2 of 10 quick changes reopened on the same symptom, compared with 0% of full-process tasks.',
        'The reopen counts exclude unclear requests, unrelated or empty notes, and undos.',
      ]);
      assert.equal(sentences[2], 'Of the 10 quick changes with measured sizes, 2 reopened and averaged 21.0 lines and 2.5 files.');
      assert.deepEqual(sentences.slice(3), [
        'The 8 that held averaged 10.0 lines and 1.0 files.',
        'Review the outcomes for Trial and consider limits of 15 changed lines and 2 files.',
      ]);
    });
  }
});
