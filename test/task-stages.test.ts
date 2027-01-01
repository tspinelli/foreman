import assert from 'node:assert/strict';
import test from 'node:test';
import type { ForemanStore } from '../src/core/store.ts';
import type { Project, RunReceipt, Task, TaskEvent, Usage } from '../src/core/types.ts';
import { completedStageTimes, estimates, stageHistory, stageSummary, taskStages, TaskStages } from '../src/server/task-stages.ts';
import { periodFigures } from '../src/server/usage-trends.ts';
import { summarizeUsage, usageHeadlines } from '../src/server/usage-summary.ts';
import { taskWaiting } from '../src/ui/page-task-waiting.js';
import { boardWaiting, boardRow } from '../src/ui/needs-row.js';
import { watchAdmission } from '../src/worker/machine-jobs.ts';

const minute = 60_000;
const at = (minutes: number) => new Date(minutes * minute).toISOString();
const event = (minutes: number, type: string, data: TaskEvent['data'] = {}, text = '') => ({ t: at(minutes), type, data, text });
const move = (minutes: number, from: string, to: string) => event(minutes, to, { from, to });
const project: Project = { id: 'trial', name: 'Trial', repo: '', subdir: '', checks: [], setup: '', gates: { types: 'types', tests: 'tests' }, agent: 'codex', rules: '' };
const task: Task = {
  id: 'trial-0001', project: project.id, title: 'Stage example', state: 'inbox', source: 'direct',
  size: 'medium', agent: 'codex', model: '', budget: { tokens: 100, minutes: 10 }, steps: ['code', 'check'],
  created: at(0), updated: at(10), request: '', plan: 'Example plan', result: '', owner_notes: '', attachments: [],
  needs_you: false, needs_you_reason: '',
};
const stages = (state: string, events: TaskEvent[] = [], changes: Partial<Task> = {}) => {
  const row = { ...task, ...changes, state: state as Task['state'] };
  return taskStages(row, project, stageHistory(row, events, []), { now: +new Date(at(10)) }).stages;
};

test('stage mapping covers the workflow, owner stops, quick changes and research', () => {
  for (const [state, stage, status] of [
    ['inbox', 'Plan', 'not started'], ['planning', 'Plan', 'in progress'], ['questions', 'Plan', 'waiting on you'],
    ['plan-ready', 'Plan', 'waiting on you'], ['queued', 'Build', 'in progress'], ['setup', 'Build', 'in progress'],
    ['running', 'Build', 'in progress'], ['checking', 'Verify', 'in progress'], ['ready', 'You', 'waiting on you'],
    ['landing', 'Ship', 'in progress'], ['done', 'Ship', 'done'], ['cancelled', 'Plan', 'skipped'],
  ]) {
    assert.equal(stages(state).find(item => item.name === stage)?.state, status, state);
    const summary = stageSummary({ ...task, state: state as Task['state'] });
    assert.equal(summary.stages.find(item => item.name === stage)?.state, status, state);
  }
  for (const [state, origin, stage] of [['stuck', 'landing', 'Ship'], ['decision', 'checking', 'Verify']]) {
    const row = stages(state, [move(5, origin, state)], { needs_you_reason: 'Please choose.' }).find(item => item.name === stage);
    assert.equal(row?.state, 'waiting on you');
    assert.equal(row?.waiting_reason, 'Please choose.');
  }
  assert.equal(stages('running', [], { lane: 'fast' })[0].label, 'Skipped, quick change');
  for (const [state, index, status] of [['running', 0, 'in progress'], ['ready', 1, 'waiting on you'], ['done', 2, 'done']] as const) {
    const result = stages(state, [], { kind: 'research' });
    assert.deepEqual(result.map(stage => stage.name), ['Research', 'You', 'Done']);
    assert.equal(result[index].state, status);
  }
});

test('summary stages identify Foreman as the holder of checks and landing commands', () => {
  const worker: Task['worker'] = { epoch: 'test', spent_ms: 0, tokens: 0, process: { pid: 123 } };
  for (const key of ['tests', 'build', 'review', 'security']) {
    const row: Task = { ...task, state: 'checking', worker: ['tests', 'build'].includes(key) ? worker : undefined,
      gates: [{ key, name: key, status: 'running', why: '', detail: '', rounds: 0 }] };
    assert.equal(stageSummary(row, true).stages[2].holder, 'foreman', key);
  }
  assert.equal(stageSummary({ ...task, state: 'landing', worker }, true).stages[4].holder, 'foreman');
  assert.deepEqual(stageSummary({ ...task, state: 'running' }, true).stages[1].holder, { agent: task.agent, model: task.model });
});

test('a queued task shows its memory hold and elapsed wait in its stages and on the board', async t => {
  const row = { ...task, state: 'queued' as const };
  const store = { listTaskSummaries: async () => [row], getProject: async () => project, readEvents: async () => [], readRuns: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  let now = 10 * minute;
  t.mock.method(Date, 'now', () => now);
  const observe = watchAdmission(store, 'Task ' + row.id, row.project, 'code', () => {});
  observe('wait', 'The Mac is busy (warn memory pressure).');
  now = 13 * minute;
  const reason = 'The Mac is busy (warn memory pressure). Waiting for 3 min.';
  assert.equal(view.rows([row], task => task, [row])[0].stages[1].label, reason);
  assert.equal((await view.board({ needs_you: [], recent: [] }, task => task, [row], 0)).running[0].stages[1].waiting_reason, reason);
  assert.equal((await view.detail(row)).staged.stages[1].waiting_reason, reason);
  observe('finish', 'Done.');
  assert.equal((await view.detail(row)).staged.stages[1].label, 'Starts within the next few seconds.');
});

test('a queued task names the feature update once all earlier tasks have landed', async () => {
  const earlier: Task = { ...task, id: 'trial-0002', title: 'Step one', state: 'landing' };
  const update: Task = { ...task, id: 'trial-0003', title: 'Sync', state: 'landing', feature_work: { action: 'sync', branch: 'drive' } };
  const row: Task = { ...task, state: 'queued', feature: 'drive', after: [earlier.id] };
  const store = { listTaskSummaries: async () => [row, earlier, update], getProject: async () => project,
    readEvents: async () => [], readRuns: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  const reason = async () => (await view.detail(row)).staged.stages[1].waiting_reason;
  assert.equal(await reason(), 'Starts after Step one (trial-0002) lands.');
  earlier.state = 'done';
  assert.equal(await reason(), 'Waiting for Sync (trial-0003) to update the feature branch.');
});

test('Needs you links a Ready dependency of an approved task but skips running work', async () => {
  const other = { ...task, id: 'trial-0002', title: 'Update search', state: 'ready' as Task['state'] };
  const row = { ...task, state: 'queued' as const, after: [other.id] };
  const store = { getProject: async () => project, readRuns: async () => [], readEvents: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  const waiting = async () => boardWaiting(await view.board({ needs_you: [], recent: [] }, t => t, [row, other], 0))
    .find(item => item.id === row.id);
  const held = await waiting();
  const html = boardRow(held, { pdot: () => '', projectName: String }, Date.now());
  assert.match(html, /href="\/t\/trial-0001".*Stage example.*Waiting on another task/s);
  assert.doesNotMatch(html, /trial-0002/);
  assert.match(taskWaiting(row, { running: [held] }), /choose Accept and land on <a class="t" href="\/t\/trial-0002">Update search<\/a>/s);
  other.state = 'running';
  assert.equal(await waiting(), undefined);
});

test('Needs you shows a Ready capacity blocker only when ongoing landings cannot free a slot', async () => {
  const row = { ...task, state: 'queued' as const };
  const records = [row, { ...task, id: 'trial-0002', title: 'Update search', state: 'ready' as const },
    { ...task, id: 'trial-0003', state: 'landing' as const }];
  const gates = { landing_limit: 1 };
  const store = { getProject: async () => ({ ...project, gates }), readRuns: async () => [], readEvents: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  const observe = watchAdmission(store, 'Task ' + row.id, row.project, 'code', () => {});
  const waiting = async () => {
    observe('wait', `Waiting: 2 tasks are built and not yet landed, and the limit is ${gates.landing_limit}. On a Ready task, choose Accept and land or Ask for changes to free a slot.`);
    return boardWaiting(await view.board({ needs_you: [], recent: [] }, t => t, records, 0)).find(item => item.id === row.id);
  };
  assert.match(taskWaiting(row, { running: [await waiting()] }),
    /choose Accept and land or Ask for changes on <a class="t" href="\/t\/trial-0002">Update search<\/a>/);
  gates.landing_limit = 2;
  assert.equal(await waiting(), undefined);
});

test('an inbox card and its page name the landing task and its current activity', async () => {
  const blocker = { ...task, id: 'trial-0002', title: 'Update Background Assets', state: 'landing' as const };
  const records = [task, blocker];
  const store = { getProject: async () => project, listTaskSummaries: async () => records, readRuns: async () => [],
    readEvents: async (id: string) => id === blocker.id ? [event(1, 'activity', {}, 'Installing CocoaPods in ios.'), event(2, 'activity', {}, '$ pod install')] : [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  const observe = watchAdmission(store, 'Task ' + task.id, task.project, 'code', () => {});
  observe('wait', 'Waiting: 4 tasks are built and not yet landed, and the limit is 4. On a Ready task, choose Accept and land or Ask for changes to free a slot.');
  const expected = 'Waiting for Update Background Assets (trial-0002) to land: Installing CocoaPods in ios.';
  const board = await view.board({ needs_you: [], recent: [] }, row => ({ id: row.id }), records, 0);
  assert.equal(board.running.find(row => row.id === task.id)?.stages.find(stage => stage.current)?.label, expected);
  assert.equal((await view.detail(task)).staged.stages[0].waiting_reason, expected);
});

test('a capacity wait identifies the running Try it copy', async () => {
  const other = { ...task, id: 'trial-0112', trying: { running: true } };
  const store = { getProject: async () => project, listTaskSummaries: async () => [task, other],
    readEvents: async () => [], readRuns: async () => [] } as unknown as ForemanStore;
  watchAdmission(store, 'a build for ' + other.id, other.project, 'build', () => {})('start', 'Running');
  watchAdmission(store, 'Task ' + task.id, task.project, 'plan', () => {})('wait', 'needs 2 cores, 0 free');
  const detail = await new TaskStages(store, () => false).detail(task);
  assert.equal(detail.staged.stages[0].waiting_reason, 'Waiting for the test copy for trial-0112 to stop.');
});

test('a capacity wait names the running check and clears when the waiting task starts', async () => {
  const other = { ...task, id: 'trial-0002', title: 'Update search' };
  const store = { getProject: async () => project, listTaskSummaries: async () => [task, other],
    readEvents: async () => [], readRuns: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  watchAdmission(store, 'Check ' + other.id, other.project, 'test', () => {})('start', 'Running');
  watchAdmission(store, 'Task ' + task.id, task.project, 'plan', () => {})('wait', 'needs 2 cores, 0 free');
  assert.equal((await view.detail(task)).staged.stages[0].waiting_reason, 'Waiting for a free heavy slot: a check for Update search (trial-0002) is running.');
  assert.equal((await view.detail({ ...task, state: 'planning', updated: at(12) })).staged.stages[0].waiting_reason, undefined);
});

test('scheduler placeholders promise a start soon and reservations name the job ahead', async () => {
  const store = { getProject: async () => project, listTaskSummaries: async () => [task],
    readEvents: async () => [], readRuns: async () => [] } as unknown as ForemanStore;
  const view = new TaskStages(store, () => false);
  const observe = watchAdmission(store, 'Task ' + task.id, task.project, 'plan', () => {});
  const ahead = watchAdmission(store, 'Try it on iPhone', task.project, 'try', () => {});
  ahead('wait', 'Waiting for available resources.');
  for (const [reason, expected] of [
    ['Waiting for available resources.', 'Starts within the next few seconds.'],
    ['The job fits the available resources and is waiting to start.', 'Starts within the next few seconds.'],
    [`saving cores for a Try it or release job (${ahead.id})`, 'Waiting for Try it on iPhone to start first.'],
  ]) {
    observe('wait', reason);
    const board = await view.board({ needs_you: [], recent: [] }, row => row, [task], 0);
    assert.equal(board.running[0].stages[0].waiting_reason, expected);
    assert.equal((await view.detail(task)).staged.stages[0].waiting_reason, expected);
  }
});

test('Build shows the capacity fallback wait until the replacement process starts', () => {
  const row: Task = { ...task, state: 'running' };
  const reason = "The model was still at capacity after 1, 3 and 10 minutes. Foreman will run this step with the other provider's model if this project has one.";
  const events = [
    move(1, 'queued', 'running'),
    event(3, 'hiccup-retried', { hiccup: 'agent-capacity', auto: true, from: 'running', to: 'running', wait_kind: 'queue' }, reason),
  ];
  const build = (runs: RunReceipt[]) =>
    taskStages(row, project, stageHistory(row, events, runs), { now: 10 * minute, live: true }).stages.find(stage => stage.name === 'Build');
  const replacement: RunReceipt = { run: 2, agent: 'claude', model: 'fallback-model', step: 'code', started: at(4),
    ended: null, exit: null, tokens: { input: 0, output: 0, cached: 0 }, commits: [], session_id: '' };
  assert.equal(build([])?.waiting_reason, reason);
  assert.equal(build([replacement])?.waiting_reason, reason);
  assert.equal(build([{ ...replacement, process_started: at(5), process_pid: 123 }])?.waiting_reason, undefined);
});

test('working time counts the union of processes and leaves gaps as waiting', () => {
  const row: Task = { ...task, state: 'ready', updated: at(10) };
  const events = [
    move(1, 'inbox', 'queued'), move(3, 'queued', 'running'),
    event(3, 'stage-command-start', { command: 'setup' }), event(5, 'stage-command-end', { command: 'setup' }),
    move(7, 'running', 'checking'), event(7, 'gate-started', { gate: 'tests' }),
    event(8, 'stage-command-start', { command: 'tests' }), event(9, 'stage-command-end', { command: 'tests' }),
    event(9, 'check-passed', { gate: 'tests' }), move(10, 'checking', 'ready'),
  ];
  const run: RunReceipt = { run: 1, agent: 'codex', model: 'test-model', step: 'code', started: at(2), process_started: at(4),
    ended: at(6), exit: 0, tokens: { input: 0, output: 0, cached: 0 }, commits: [], session_id: '' };
  const result = taskStages(row, project, stageHistory(row, events, [run]), { now: 12 * minute });
  assert.deepEqual(result.stage_time, { working_ms: 4 * minute, waiting_ms: 8 * minute });
  assert.deepEqual(result.stages.map(({ working_ms, waiting_ms }) => [working_ms / minute, waiting_ms / minute]),
    [[0, 1], [3, 3], [1, 2], [0, 2], [0, 0]]);
  assert.equal(result.stages[1].label, 'Done, took 3 min');
  assert.equal(result.stages[0].label, 'Done');
});

test('Verify lists configured checks in order and reports test progress and fix rounds', () => {
  const row: Task = { ...task, state: 'checking', gates: [
    { key: 'types', name: 'Type check', status: 'passed', why: '', detail: '', rounds: 0 },
    { key: 'tests', name: 'Tests', status: 'running', why: '', detail: '', rounds: 1 },
    { key: 'review', name: 'Review', status: 'pending', why: '', detail: '', rounds: 0 },
  ] };
  const events = [
    move(1, 'running', 'checking'), event(2, 'gate-started', { gate: 'tests' }),
    event(3, 'stage-command-start', { command: 'tests', total: 4 }),
    event(5, 'stage-test-progress', { command: 'tests', completed: 2 }),
  ];
  const read = (config: Project, task: Task, expected?: ReturnType<typeof estimates>) =>
    taskStages(task, config, stageHistory(task, events, []), { now: 6 * minute, live: true, expected }).stages[2];
  const finished: Task = { ...task, state: 'done', updated: at(35) };
  const past = (result: 'check-passed' | 'check-failed') => ({ task: finished, history: stageHistory(finished, [
    move(1, 'running', 'checking'), event(1, 'gate-started', { gate: 'tests' }),
    event(2, 'activity', {}, 'Waiting for the Mac: another check is running.'),
    event(31, 'stage-command-start', { command: 'tests' }), event(34, 'stage-command-end', { command: 'tests' }),
    event(34, result, { gate: 'tests' }), move(35, 'checking', 'done'),
  ], []) });
  const samples = [past('check-failed'), ...Array.from({ length: 4 }, () => past('check-passed'))];
  const expected = estimates(samples);
  assert.equal(expected.stages.get('Verify'), 3 * minute);
  assert.equal(expected.checks.get('tests'), 3 * minute);
  assert.equal(read(project, row, estimates(samples.slice(1))).label, 'Tests');
  const open = read(project, row, expected);
  assert.deepEqual(open.checks?.map(({ key, status }) => [key, status]), [
    ['types', 'passed'], ['tests', 'running'], ['build', 'not set'], ['review', 'next'], ['security', 'not needed'],
  ]);
  assert.equal(open.fix_rounds, 1);
  assert.equal(open.label, 'Tests, 1 min left');
  const tests = open.checks?.find(item => item.key === 'tests');
  assert.deepEqual(tests && 'files_total' in tests && 'files_done' in tests ? [tests.files_done, tests.files_total] : [], [2, 4]);
  const capped = read(project, row, { ...expected, checks: new Map([['tests', 30_000]]) });
  assert.equal(capped.label, 'Tests, less than a minute left');
  const cappedTests = capped.checks?.find(item => item.key === 'tests');
  assert.equal(cappedTests && 'remaining_ms' in cappedTests && cappedTests.remaining_ms, 30_000);
  const withBuild = read({ ...project, build_gate: { enabled: true, command: 'build' } }, { ...row, gates: undefined });
  assert.equal(withBuild.checks?.find(item => item.key === 'build')?.status, 'next');
});

test('Verify says when a check is waiting for its turn in the lane', () => {
  const row: Task = { ...task, state: 'checking', gates: [{ key: 'tests', name: 'Tests', status: 'running', why: '', detail: '', rounds: 0 }] };
  const events = [move(1, 'running', 'checking'), event(1, 'gate-started', { gate: 'tests' }),
    event(2, 'activity', {}, 'Waiting for the Mac: another check is running.')];
  for (const [ahead, label] of [[0, 'Waiting its turn'], [2, 'Waiting its turn: 2 jobs ahead']] as const) {
    const { stages } = taskStages(row, project, stageHistory(row, events, []), { queueAhead: ahead, live: true, now: 10 * minute });
    assert.equal(stages[2].label, label);
    assert.equal(stages[2].waiting_reason, label);
    assert.equal(stageSummary(row, true, ahead).stages[2].label, label);
  }
  const busy = 'The Mac is busy (load 32 on 10 cores); starting when it calms down';
  const history = stageHistory(row, [...events, event(3, 'activity', { wait_kind: 'machine' }, busy)], []);
  assert.equal(taskStages(row, project, history, { queueAhead: 0, live: true }).stages[2].label, busy);
});

test('Ship separates post-merge tests from verification and includes configured release builds', () => {
  const row: Task = { ...task, state: 'done', landed_commit: 'abc123' };
  const accepted = move(1, 'ready', 'landing'), landed = move(9, 'landing', 'done');
  const shipping = [
    accepted, event(2, 'stage-command-start', { command: 'merge', operation: 'merge' }),
    event(3, 'stage-command-end', { command: 'merge', operation: 'merge', status: 'passed' }),
  ];
  const read = (config: Project, tests: TaskEvent[]) => taskStages(row, config, stageHistory(row,
    [...shipping, ...tests, event(8, 'landing-pushed'), landed], []), { now: 10 * minute }).stages[4].checks;
  const skipped = read(project, [event(4, 'gate-skipped', { gate: 'tests' })]);
  assert.deepEqual(skipped?.map(({ key, status }) => [key, status]), [['merge', 'passed'], ['push', 'passed']]);
  const run = read({ ...project, release: 'release' }, [
    event(4, 'gate-started', { gate: 'tests' }), event(7, 'check-passed', { gate: 'tests' }),
  ]);
  assert.deepEqual(run?.map(({ key, status }) => [key, status]), [
    ['merge', 'passed'], ['landing-tests', 'passed'], ['push', 'passed'], ['release', 'next'],
  ]);
  assert.equal(run?.[0].duration_ms, minute);
});


test('usage figures share the token basis and aggregate stage working and waiting time', async () => {
  const landed = (id: string, offset: number) => ({
    task: { ...task, id, created: at(offset), updated: at(offset + 10), state: 'done' as const },
    events: [move(offset + 1, 'inbox', 'running'), move(offset + 5, 'running', 'ready'),
      move(offset + 9, 'ready', 'landing'), event(offset + 10, 'done', { from: 'landing', to: 'done', action: 'landed' })],
  });
  const current = landed(task.id, 10), previous = landed('trial-0002', 0);
  const run = (id: string, offset: number, input: number): Usage => ({
    project: task.project, task: id, run: 1, agent: 'codex', model: '', step: 'code',
    started: at(offset + 2), ended: at(offset + 5), exit: 0, commits: [], session_id: '',
    tokens: { input, cached: 20, output: 10 },
  });
  const currentRun = run(current.task.id, 10, 210);
  const prior = run(previous.task.id, 0, 110), chat = run('chat:trial', 10, 60);
  const early = { ...run(current.task.id, 8, 90), run: 2 };
  const daily = summarizeUsage([currentRun, chat], 'UTC');
  assert.deepEqual(daily.days.map(day => [day.k, day.i - day.c + day.o]), [['1970-01-01', 250]]);
  assert.equal(daily.cache[0].tokens.cached, 40);
  const internal = landed('self-0001', 0);
  internal.task.project = 'self';
  internal.events.unshift(move(0, 'ready', 'queued'));
  const selfRun = { ...run(internal.task.id, 0, 510), project: 'self' };
  const period = { since: 11 * minute, until: 25 * minute, previousSince: 0 };
  const foreman = { id: 'self', foreman: true };
  const summary = await usageHeadlines([current, previous, internal], [currentRun, chat, early, prior, selfRun],
    period, [foreman, { id: task.project, foreman: false }],
    async id => id === current.task.id ? [currentRun] : [prior]);
  assert.deepEqual(summary.groups.map(group => group.foreman), [false, true]);
  const [apps, self] = summary.groups;
  assert.deepEqual(apps.current.tokens_per_landed, { value: 280, tasks: 1 });
  assert.deepEqual(apps.previous.tokens_per_landed, { value: 100, tasks: 1 });
  assert.deepEqual(self.current.tokens_per_landed, { value: null, tasks: 0 });
  assert.deepEqual(self.previous.tokens_per_landed, { value: 500, tasks: 1 });
  assert.deepEqual(apps.current.accepted, { value: 1, tasks: 1 });
  assert.deepEqual(apps.previous.accepted, { value: 1, tasks: 1 });
  assert.deepEqual(self.previous.accepted, { value: 0, tasks: 1 });
  const filtered = await usageHeadlines([internal], [selfRun], period, [foreman], async () => [selfRun]);
  assert.deepEqual(filtered.groups, [self]);
  assert.deepEqual(summary.stages.map(stage => [stage.name, stage.working_ms / minute, stage.waiting_ms / minute]),
    [['Waiting to start', 0, 1], ['Plan', 0, 0], ['Build', 3, 1], ['Verify', 0, 0], ['You', 0, 4], ['Ship', 0, 1]]);
});

test('usage excludes parked time, separates the queue and uses medians across landed tasks', () => {
  const row: Task = { ...task, state: 'done', updated: at(110) };
  const events = [
    event(1, 'approved', { from: 'inbox', to: 'queued', action: 'approve-later' }),
    event(100, 'released'), move(103, 'queued', 'running'), move(105, 'running', 'ready'),
    move(107, 'ready', 'landing'), move(108, 'landing', 'stuck'), move(109, 'stuck', 'landing'),
    event(110, 'done', { from: 'landing', to: 'done', action: 'landed' }),
  ];
  const stages = completedStageTimes(row, events, []);
  assert.deepEqual(stages.slice(0, 3), [
    { name: 'Waiting to start', working_ms: 0, waiting_ms: 4 * minute },
    { name: 'Plan', working_ms: 0, waiting_ms: 0 },
    { name: 'Build', working_ms: 0, waiting_ms: 2 * minute },
  ]);
  const view = taskStages(row, project, stageHistory(row, events, []));
  assert.equal(view.stages.find(stage => stage.name === 'Plan')?.queue_ms, minute);
  assert.equal(view.stages.find(stage => stage.name === 'Build')?.queue_ms, 3 * minute);
  const quick = { ...row, lane: 'fast' } as const;
  const quickView = taskStages(quick, project, stageHistory(quick, events, []));
  assert.equal(quickView.stages.find(stage => stage.name === 'Build')?.queue_ms, 4 * minute);
  const ship = view.stages.find(stage => stage.name === 'Ship');
  assert.equal(ship?.landing_attempts, 2);
  assert.equal(ship?.landed_at, at(110));
  const night = +new Date(2026, 11, 24, 23, 30) / minute;
  const answer = night + 9 * 60;
  const history = [
    { task: row, events: [move(night, 'checking', 'ready'), move(answer, 'ready', 'queued'),
      move(answer + 1, 'checking', 'ready'), move(answer + 6, 'ready', 'landing'),
      event(answer + 7, 'done', { action: 'landed', to: 'done' })] },
    { task: { ...row, id: 'trial-0002', kind: 'research' as const }, events: [
      move(answer, 'running', 'ready'), event(answer + 30, 'research-started', { from: 'ready', to: 'running', action: 'follow-up' }),
      move(answer + 31, 'running', 'ready'), event(answer + 36, 'done', { from: 'ready', to: 'done', action: 'finish' })] },
    { task: { ...row, id: 'trial-0003', kind: 'research' as const },
      events: [move(answer, 'running', 'ready'), event(answer + 180, 'done', { from: 'ready', to: 'done', action: 'finish' })] },
    { task: { ...row, id: 'trial-0004', kind: 'batch' as const }, events: [move(answer, 'running', 'ready'), move(answer + 240, 'ready', 'done')] },
    { task: { ...row, id: 'trial-0005' }, events: [move(answer, 'checking', 'ready'), event(answer, 'low-risk-landing'),
      move(answer, 'ready', 'landing'), event(answer + 1, 'done', { action: 'landed', to: 'done' })] },
  ];
  const { current } = periodFigures(history, new Map(), { since: answer * minute, until: (answer + 240) * minute, previousSince: 0 });
  assert.deepEqual(current.accepted, { value: 1 / 3, tasks: 3 });
  // The overnight decision contributes 120 minutes. Sorted waits are 5, 5, 30, 120, 180 and 240.
  assert.deepEqual(current.waiting, { value: 75 * minute, tasks: 4 });
});

test('Fixed again counts each named landing once after its full 14 days', () => {
  const day = 24 * 60;
  let next = 1000;
  const landing = (id: string, when: number) => ({ task: { ...task, id },
    events: [event(when, 'done', { action: 'landed', to: 'done' })] });
  const mention = (title: string, when: number, request = '', project = task.project) => ({
    task: { ...task, id: 'trial-' + next++, project, title, request, created: at(when) }, events: [],
  });
  const history = [
    landing('trial-0001', day), landing('trial-0002', day), landing('trial-0003', day),
    landing('trial-0004', 0), landing('trial-0005', 3 * day),
    mention('Fix again: Stage example', 2 * day, 'Still broken.\n\nThis came back after trial-0001 ("Stage example") was done.'),
    mention('Also see trial-0002', 15 * day), mention('Duplicate trial-0002', 15 * day),
    mention('Systemic fix: trial-0003', 2 * day), mention('trial-0003', day - 1),
    mention('trial-0003', 15 * day + 1), mention('trial-0003', 2 * day, '', 'other'),
  ];
  const { current, previous } = periodFigures(history, new Map(), { previousSince: 13 * day * minute, since: 15 * day * minute, until: 16 * day * minute });
  assert.deepEqual(current.fixed, { value: 2 / 3, tasks: 3 });
  assert.deepEqual(previous.fixed, { value: 0, tasks: 1 });
});

test('Ship counts batch attempts that fall back to individual landing', () => {
  const row: Task = { ...task, state: 'done', updated: at(4) };
  for (const retry of ['landing-batch-dropped', 'landing-batch-retry']) {
    const events = [move(1, 'ready', 'landing'), event(2, retry),
      event(4, 'done', { from: 'landing', to: 'done', action: 'landed' })];
    const ship = taskStages(row, project, stageHistory(row, events, [])).stages.find(stage => stage.name === 'Ship');
    assert.equal(ship?.landing_attempts, 2, retry);
    assert.equal(ship?.landed_at, at(4));
  }
});
