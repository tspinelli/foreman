import { awaitingStart, startWaits, type StartBlocker } from './start-wait.ts';
import type { ForemanStore } from '../core/store.ts';
import { textFile } from '../core/files.ts';
import type { Change, Project, RunReceipt, Task, TaskEvent } from '../core/types.ts';
import { queuedBuildsAhead } from '../worker/build-queue.ts';
import { fullSuite, requiredGates } from '../worker/config.ts';
import { baseCheckLandingQueue, batchWait, landingKey, landingOrder } from '../worker/landing.ts';
import { isLandingLimitWait } from '../worker/landing-limit.ts';
import { machineJobs } from '../worker/machine-jobs.ts';
import type { ReleaseState } from '../worker/release.ts';

const codeStages = ['Plan', 'Build', 'Verify', 'You', 'Ship'] as const;
const researchStages = ['Research', 'You', 'Done'] as const;
type Stage = typeof codeStages[number] | typeof researchStages[number];
type StageState = 'done' | 'in progress' | 'waiting on you' | 'skipped' | 'not started';
type CheckStatus = 'passed' | 'running' | 'next' | 'failed' | 'not needed' | 'not set';
const byState: Record<string, Stage> = {
  inbox: 'Plan', planning: 'Plan', questions: 'Plan', 'plan-ready': 'Plan',
  queued: 'Build', setup: 'Build', running: 'Build', checking: 'Verify', ready: 'You', landing: 'Ship', done: 'Ship',
};
const terminal = (state: string) => state === 'done' || state === 'cancelled';
const ownerStates = new Set(['questions', 'plan-ready', 'ready', 'stuck', 'decision']);
const timestamp = (time?: string | null) => time ? Date.parse(time) : NaN;
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60000));
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

function stageAt(task: Readonly<Task>, state: string, previous?: Stage): Stage {
  if (task.kind === 'research') return state === 'done' ? 'Done' : state === 'ready' ? 'You'
    : ['stuck', 'decision', 'cancelled'].includes(state) ? previous ?? 'Research' : 'Research';
  return byState[state] ?? previous ?? (task.landing || task.landing_queued_at ? 'Ship' : task.decision?.gate || task.gates?.length ? 'Verify' : task.started_at ? 'Build' : 'Plan');
}

type Slot = { stage: Stage; state: string; parked: boolean; from: number; until: number };
const isStartWait = ({ state, parked }: Pick<Slot, "state" | "parked">) => !parked && (state === "inbox" || state === "queued");
type Attempt = { from: number; until?: number; total?: number; completed?: number; progressAt?: number };
type GateAttempt = Attempt & { key: string; landing: boolean; status?: CheckStatus; waited?: boolean; test?: Attempt };
type Interval = Attempt;
type History = ReturnType<typeof stageHistory>;

function gateStatus(status: string): CheckStatus {
  if (status === 'pending') return 'next';
  if (status === 'skipped' || status === 'overridden') return 'not needed';
  return status === 'passed' || status === 'failed' || status === 'running' ? status : 'next';
}

export function stageHistory(task: Readonly<Task>, events: TaskEvent[], runs: RunReceipt[]) {
  const created = timestamp(task.created);
  const quick = quickLane(task) || events.some(event => event.data.action === 'quick');
  const stageFor = (state: string, previous?: Stage) => quick && task.kind !== 'research' && state === 'inbox' ? 'Build' : stageAt(task, state, previous);
  const first = events.find(event => typeof event.data.from === 'string');
  const slots: Slot[] = [];
  let state = String(first?.data.from ?? (events.some(event => event.data.to) ? 'inbox' : task.state));
  let stage = stageFor(state), from = created;
  const firstBacklog = events.find(event => ['released', 'backlogged'].includes(event.type) || event.data.action === 'approve-later');
  let parked = firstBacklog?.type === 'released' || (!firstBacklog && Boolean(task.backlog));
  let landingAttempts = Number(state === 'landing');
  let landedAt: string | undefined;
  const visited = new Set<Stage>([stage]);
  const commands = new Map<string, Interval>();
  const landing = new Map<string, Attempt & { status?: CheckStatus }>();
  const gates = new Map<string, GateAttempt>();
  const gateHistory: GateAttempt[] = [];
  let activeGate: GateAttempt | undefined;
  let activity: TaskEvent | undefined;
  let pushed: CheckStatus | undefined;
  let merged = false, batched = false;
  let batchTests: number | undefined;
  let ended: number | undefined;

  for (const event of events) {
    const at = timestamp(event.t), { data } = event;
    if (typeof data.to === 'string' || event.type === 'released') {
      slots.push({ stage, state, parked, from, until: Math.max(from, at) });
      if (data.to === 'landing' && state !== 'landing') landingAttempts++;
      if (data.to === 'done' && data.action === 'landed') landedAt = event.t;
      if (event.type === 'released') parked = false;
      if (event.type === 'backlogged' || data.action === 'approve-later') parked = true;
      if (activeGate && data.to !== state) {
        activeGate.until ??= at;
        activeGate = undefined;
      }
      if (typeof data.to === 'string') state = data.to;
      stage = stageFor(state, stage);
      from = Math.max(from, at);
      visited.add(stage);
      activity = undefined;
      ended = terminal(state) ? at : undefined;
    }
    if (event.type === 'activity' || data.wait_kind || event.type === 'setup-started' && event.text === 'Getting the project ready.') activity = event;
    if (activeGate && event.type === 'activity' && (data.wait_kind || /^waiting\b/i.test(event.text))) activeGate.waited = true;
    if (event.type === 'landing-merge') merged = true;
    if (event.type === 'landing-resolved') {
      merged = true;
      const merge = landing.get('merge');
      if (merge) merge.status = 'passed';
    }
    if (['landing-retry', 'landing-batch-dropped', 'landing-batch-retry'].includes(event.type)) {
      if (state === 'landing' && data.to !== 'landing') landingAttempts++;
      if (event.type === 'landing-retry') {
        pushed = undefined;
        landing.delete('push');
        landing.delete('merge');
      }
    }
    if (event.type === 'landing-pushed') pushed = 'passed';
    if (event.type === 'landing-no-remote') pushed = 'not needed';
    if (Array.isArray(data.batch) && data.to === 'done') {
      batched = true;
      pushed = 'passed';
      if (typeof data.test_ms === 'number' && data.test_ms > 0) batchTests = data.test_ms;
    }
    if (typeof data.gate === 'string') {
      const landing = state === 'landing' || data.landing === true;
      const key = (landing ? 'landing:' : '') + data.gate;
      if (event.type === 'gate-started') {
        activeGate = { key: data.gate, landing, from: at };
        gates.set(key, activeGate);
        gateHistory.push(activeGate);
      }
      if (['check-passed', 'check-failed', 'gate-finished', 'gate-skipped'].includes(event.type)) {
        const attempt = gates.get(key) ?? { key: data.gate, landing, from: at };
        attempt.until = at;
        attempt.status = gateStatus(event.type === 'gate-skipped' ? 'skipped' : String(data.status ?? (event.type === 'check-failed' ? 'failed' : 'passed')));
        gates.set(key, attempt);
        if (attempt === activeGate) activeGate = undefined;
      }
    }
    if (typeof data.command === 'string') {
      if (event.type === 'stage-command-start') {
        activity = undefined;
        const attempt: Interval = { from: at, ...(typeof data.total === 'number' && { total: data.total, completed: 0 }) };
        commands.set(data.command, attempt);
        if (attempt.total && activeGate?.key === 'tests') activeGate.test = attempt;
      }
      const command = commands.get(data.command);
      if (command && event.type === 'stage-command-end') {
        command.until = at;
        if (typeof data.completed === 'number') command.completed = data.completed;
      }
      if (command && typeof data.operation === 'string') {
        if (event.type === 'stage-command-start') landing.set(data.operation, command);
        if (event.type === 'stage-command-end' && landing.get(data.operation) === command) {
          landing.set(data.operation, { ...command, status: gateStatus(String(data.status)) });
        }
      }
      if (command && event.type === 'stage-test-progress' && typeof data.completed === 'number') {
        command.completed = data.completed;
        command.progressAt = at;
      }
    }
  }
  if (state !== task.state) {
    const at = Math.max(from, timestamp(task.updated));
    slots.push({ stage, state, parked, from, until: at });
    state = task.state;
    from = at;
    stage = stageFor(task.state, stage);
    visited.add(stage);
    ended = terminal(task.state) ? at : undefined;
  }
  const work: Interval[] = [...commands.values()];
  for (const run of runs) {
    if (!run.ended && !run.process_pid) continue;
    if (run.ended && run.exit === null && !run.process_pid && !run.process_started) continue;
    work.push({ from: timestamp(run.process_started ?? run.started), until: run.ended ? timestamp(run.ended) : undefined });
  }
  // Older command checks have gate boundaries but no process timestamps.
  const commandList = [...commands.values()];
  for (const gate of gateHistory) {
    if (gate.waited || !gate.until || !['passed', 'failed'].includes(gate.status ?? '') || ['review', 'security'].includes(gate.key)) continue;
    if (!commandList.some(command => command.from >= gate.from && command.from <= gate.until!)) work.push(gate);
  }
  return { slots, current: { stage, state, parked, from }, landedAt, landingAttempts, visited, ended, work, runs, gates, landing, activity, pushed, merged, batched, batchTests,
    quick };
}

type Time = { working_ms: number; waiting_ms: number };
function working(work: Interval[], from: number, until: number, live: boolean) {
  const spans = work.map(interval => ({
    from: Math.max(from, interval.from),
    until: Math.min(until, interval.until ?? (live ? until : interval.from)),
  })).filter(span => span.until > span.from).sort((a, b) => a.from - b.from);
  let end = from, total = 0;
  for (const span of spans) {
    total += Math.max(0, span.until - Math.max(end, span.from));
    end = Math.max(end, span.until);
  }
  return total;
}

function times(task: Readonly<Task>, history: History, now: number, live: boolean, release?: ReleaseState, usage = false) {
  const time = new Map<Stage | "Waiting to start", Time>();
  const end = Math.max(history.current.from, history.ended ?? (terminal(task.state) ? timestamp(task.updated) : now));
  const slots = [...history.slots, { ...history.current, until: end }];
  for (const slot of slots) {
    const { stage, parked, from, until } = slot;
    const duration = working(history.work, from, until, live && !ownerStates.has(task.state) && !terminal(task.state));
    const wait = usage && parked ? 0 : Math.max(0, until - from - duration);
    const queued = isStartWait(slot) ? wait : 0;
    const previous = time.get(stage) ?? { working_ms: 0, waiting_ms: 0 };
    const queue = time.get('Waiting to start') ?? { working_ms: 0, waiting_ms: 0 };
    if (usage) queue.waiting_ms += queued;
    time.set('Waiting to start', queue);
    time.set(stage, { working_ms: previous.working_ms + (usage && stage === 'You' ? 0 : duration),
      waiting_ms: previous.waiting_ms + wait - (usage ? queued : 0) + (usage && stage === 'You' ? duration : 0) });
  }
  if (release && terminal(task.state) && task.kind !== 'research') {
    const start = Math.max(end, timestamp(release.since));
    const finish = Math.max(start, release.running ? now : timestamp(release.finished ?? release.since));
    const commandStart = timestamp(release.command_started);
    const commandEnd = Math.min(finish, release.command_finished ? timestamp(release.command_finished) : finish);
    const duration = Number.isFinite(commandStart) ? Math.max(0, commandEnd - Math.max(start, commandStart)) : 0;
    const ship = time.get('Ship') ?? { working_ms: 0, waiting_ms: 0 };
    time.set('Ship', { working_ms: ship.working_ms + duration, waiting_ms: ship.waiting_ms + finish - end - duration });
  }
  return time;
}

export function completedStageTimes(task: Readonly<Task>, events: TaskEvent[], runs: RunReceipt[]) {
  const time = times(task, stageHistory(task, events, runs), Date.parse(task.updated), false, undefined, true);
  return (["Waiting to start", ...codeStages] as const).map(name => ({ name, ...(time.get(name) ?? { working_ms: 0, waiting_ms: 0 }) }));
}

type Expectations = { stages: Map<Stage, number>; checks: Map<string, number> };
const estimateKey = (task: Readonly<Task>) => (task.kind ?? '') + ':' + task.size;
const noExpectations = (): Expectations => ({ stages: new Map(), checks: new Map() });
export function estimates(samples: { task: Readonly<Task>; history: History }[]): Expectations {
  const result = noExpectations();
  const median = (values: number[]) => {
    if (values.length < 5) return;
    values.sort((a, b) => a - b);
    return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
  };
  const observed = samples.map(({ task, history }) => ({ time: times(task, history, 0, false), gates: history.gates, work: history.work }));
  for (const stage of [...codeStages, ...researchStages]) {
    const ms = median(observed.flatMap(({ time }) => time.get(stage)?.working_ms ? [time.get(stage)!.working_ms] : []));
    if (ms !== undefined) result.stages.set(stage, ms);
  }
  for (const key of new Set(observed.flatMap(({ gates }) => [...gates.keys()]))) {
    const ms = median(observed.flatMap(({ gates, work }) => {
      const attempt = gates.get(key);
      if (!attempt?.until || (attempt.status !== 'passed' && attempt.status !== 'failed')) return [];
      const duration = working(work, attempt.from, attempt.until, false);
      return duration > 0 ? [duration] : [];
    }));
    if (ms !== undefined) result.checks.set(key, ms);
  }
  return result;
}

function checkTiming(attempt: GateAttempt | undefined, expected_ms: number | undefined, now: number) {
  const test = attempt?.test;
  const running = test && test.until === undefined && attempt?.until === undefined;
  const completed = test?.completed ?? 0;
  const remaining_ms = running && test.total && expected_ms !== undefined
    ? Math.max(0, Math.min(expected_ms, completed && test.progressAt
      ? (test.progressAt - test.from) * test.total / completed - (now - test.from)
      : expected_ms - (now - test.from)))
    : undefined;
  return {
    duration_ms: attempt ? Math.max(0, (attempt.until ?? now) - attempt.from) : undefined,
    expected_ms,
    ...(running && test.total && { files_done: completed, files_total: test.total, label: completed + ' of ' + test.total + ' files', remaining_ms }),
  };
}

function verifyChecks(task: Readonly<Task>, project: Project, history: History, expected: Expectations, now: number) {
  const planned = requiredGates(project, task, task.files ?? []);
  const saved = new Map(task.gates?.map(gate => [gate.key, gate]));
  const required = new Map(planned.map(gate => [gate.key, gate]));
  const keys = [...new Set(['types', ...(required.has('lint') || saved.has('lint') ? ['lint'] : []), 'tests',
    ...[...required.keys(), ...saved.keys()].filter(key => !['types', 'lint', 'tests', 'build', 'review', 'security'].includes(key)),
    'build', 'review', 'security'])];
  return keys.map(key => {
    const gate = saved.get(key), attempt = history.gates.get(key);
    const configured = key === 'tests' ? Boolean(fullSuite(project) || project.gates?.tests)
      : key === 'types' || key === 'lint' ? Boolean(project.gates?.[key])
      : key === 'build' ? Boolean(project.build_gate?.enabled && project.build_gate.command.trim()) : true;
    const needed = required.has(key) && (!task.gates || saved.has(key));
    const status: CheckStatus = history.current.stage === 'Ship' && attempt?.status ? attempt.status : !configured && (!gate || gate.status === 'skipped' || gate.status === 'pending') ? 'not set'
      : gate && gate.status !== 'pending' ? gateStatus(gate.status) : needed ? 'next' : 'not needed';
    const run = (key === 'review' || key === 'security') ? history.runs.findLast(run => run.step === key || run.step === 'chat' && run.chat_step === key) : undefined;
    const currentAttempt = status === 'next' || status === 'not set' ? undefined : attempt;
    const timing = checkTiming(currentAttempt, expected.checks.get(key), now);
    const work = currentAttempt && working(history.work, currentAttempt.from, currentAttempt.until ?? now, status === 'running');
    const count = key === 'tests' && gate?.tests_ran && status !== 'running'
      ? { files_done: gate.tests_ran.length, files_total: gate.tests_ran.length + (gate.tests_skipped ?? 0),
        label: gate.tests_ran.length + ' of ' + (gate.tests_ran.length + (gate.tests_skipped ?? 0)) + ' files' } : {};
    const name = key === 'tests' ? 'Tests' : key === 'build' ? 'Build gate'
      : key === 'review' ? 'Review' : key === 'security' ? 'Security review' : (gate ?? required.get(key))?.name ?? 'Type check';
    return { key, name, status, ...timing, ...count, duration_ms: gate?.ms ?? work,
      agent: run?.agent, model: run?.model };
  });
}

function shipChecks(task: Readonly<Task>, project: Project, history: History, expected: Expectations, release: ReleaseState | undefined, now: number) {
  const landed = Boolean(task.landed_commit || history.batched || history.pushed === 'passed');
  const shipping = history.current.stage === 'Ship' && !terminal(task.state);
  const tests = history.gates.get('landing:tests');
  const merged = landed || Boolean(tests) || history.pushed === 'not needed';
  const operation = (key: string, name: string, historical: CheckStatus | undefined) => {
    const attempt = history.landing.get(key);
    const status: CheckStatus = historical ?? attempt?.status ?? (attempt && task.state === 'landing' ? 'running'
      : terminal(task.state) ? 'not needed' : 'next');
    return { key, name, status, duration_ms: attempt ? (attempt.until ?? now) - attempt.from : undefined };
  };
  const merge = operation('merge', 'Merge', merged ? 'passed' : shipping && task.state === 'landing' && history.merged && !history.landing.has('merge') ? 'running' : undefined);
  const after = tests && tests.status !== 'not needed' || history.batchTests !== undefined || shipping && task.landing?.checks_pending ? [{
    key: 'landing-tests', name: 'Tests after merge',
    status: tests?.status ?? (history.batchTests !== undefined ? 'passed' : tests && task.state === 'landing' ? 'running' : 'next'),
    ...checkTiming(tests, expected.checks.get('landing:tests'), now),
    ...(history.batchTests !== undefined && { duration_ms: history.batchTests }),
  }] : [];
  const push = operation('push', 'Push', history.pushed);
  const released = Boolean(task.build || release?.ok && (release.carried ?? release.tasks).includes(task.id));
  const buildStatus: CheckStatus = released ? 'passed' : release?.running && release.command_started ? 'running'
    : release?.ok === false ? 'failed' : terminal(task.state) && !landed ? 'not needed' : 'next';
  const build = project.release?.trim() ? [{ key: 'release', name: 'Release build', status: buildStatus,
    ...(release?.command_started && { duration_ms: Math.max(0, (release.command_finished ? timestamp(release.command_finished) : release.running ? now : timestamp(release.finished ?? release.since)) - timestamp(release.command_started)) }),
  }] : [];
  return [merge, ...after, push, ...build];
}

const quickLane = (task: Readonly<Task>) => task.lane === 'fast' ||
  Boolean(task.lane_exit) && task.plan.startsWith('Quick change:');

function stageState(task: Readonly<Task>, name: Stage, current: Stage, earlier: boolean, visited: boolean, quick: boolean, releasePending = false): StageState {
  if (name === 'Plan' && quick) return 'skipped';
  if (name === current && releasePending) return 'in progress';
  if (name === current && (task.needs_you || ownerStates.has(task.state))) return 'waiting on you';
  if (task.state === 'done' && name === current || earlier && visited) return 'done';
  if (earlier || task.state === 'cancelled' && name === current) return 'skipped';
  if (name === current && !(task.state === 'inbox' && !task.after?.length && !task.backlog)) return 'in progress';
  return 'not started';
}

function waitingReason(task: Readonly<Task>, state: StageState) {
  if (state === 'waiting on you') return oneLine(task.needs_you_reason || 'Waiting for you to continue.');
  if (state !== 'in progress') return;
  if (task.worker?.pause?.reason) return oneLine(task.worker.pause.reason);
  if (task.after?.length && ['inbox', 'queued'].includes(task.state)) return 'Waiting for the tasks it depends on to land.';
  if (task.overlap) return oneLine(task.overlap.why || 'Waiting for another task that changes the same files.');
  if (task.backlog && task.state === 'inbox') return 'In the backlog. Start it when you are ready.';
}

function pressureWait(jobs: ReturnType<typeof machineJobs>, id: string, now: number) {
  const held = jobs.find(job => job.waiting && job.task === id && isLandingLimitWait(job.reason));
  if (held) return held.reason;
  const job = jobs.find(job => job.waiting && job.task === id && /^The Mac is busy \([^)]*\b(?:warn|critical) memory pressure\b/.test(job.reason));
  if (job) return `${job.reason.replace(/\.$/, '')}. Waiting for ${minutes(now - job.at)} min.`;
}

const stageMachineWait = (state: StageState, reason?: string) =>
  state === 'in progress' || state === 'not started' && isLandingLimitWait(reason) ? reason : undefined;

function queueReason(task: Readonly<Task>, ahead: number | undefined, live: boolean, machineWait?: string) {
  if (machineWait) return machineWait;
  const batch = !live && batchWait(task);
  if (batch) return batch;
  if (task.state === 'checking' && ahead !== undefined) return ahead
    ? `Waiting its turn: ${ahead} ${ahead === 1 ? 'job' : 'jobs'} ahead` : 'Waiting its turn';
  if (ahead) return task.state === 'landing' && !live ? 'Waiting for other tasks to land first.' : `Waiting its turn: ${ahead} ${ahead === 1 ? 'job' : 'jobs'} ahead`;
  if (task.state === 'queued' && !live) return 'Waiting to start.';
}

function stageLabel(name: Stage, state: StageState, reason: string | undefined, quick: boolean, workingMs = 0, activeLabel?: string) {
  return reason ?? (state === 'done' ? workingMs ? 'Done, took ' + minutes(workingMs) + ' min' : 'Done'
    : state === 'skipped' ? name === 'Plan' && quick ? 'Skipped, quick change' : 'Skipped'
    : state === 'not started' ? 'Not started' : activeLabel ?? name + ' in progress');
}

const unfinished = (state: StageState) => state !== 'done' && state !== 'skipped';

export function stageSummary(task: Readonly<Task>, live = false, ahead?: number, expected?: Expectations, machineWait?: string, startWait?: string) {
  const names: readonly Stage[] = task.kind === 'research' ? researchStages : codeStages;
  const quick = quickLane(task);
  const current = quick && task.kind !== 'research' && task.state === 'inbox' ? 'Build'
    : stageAt(task, task.state, task.kind === 'research' && task.research?.report ? 'You' : undefined);
  const currentIndex = names.indexOf(current);
  const check = task.gates?.find(gate => gate.status === 'running');
  const agentRunning = task.state === 'planning' || task.state === 'running';
  return { stages: names.map((name, index) => {
    const state = stageState(task, name, current, index < currentIndex, true, quick);
    const active = name === current;
    const reason = active ? startWait ?? waitingReason(task, state) ?? queueReason(task, ahead, live, stageMachineWait(state, machineWait)) : undefined;
    const holder = state === 'waiting on you' || name === 'You' ? 'you'
      : active && state === 'in progress' && agentRunning && !reason ? { agent: task.agent, model: task.model } : 'foreman';
    const activity = name === 'Verify' ? check?.name : undefined;
    return { name, state, label: stageLabel(name, state, reason, quick, 0, activity), holder,
      current: active, waiting_reason: reason, queue_ahead: active ? ahead : undefined, expected_ms: unfinished(state) ? expected?.stages.get(name) : undefined };
  }) };
}

export function taskStages(task: Readonly<Task>, project: Project, history: History, {
  now = Date.now(), live = false, expected = noExpectations(), queueAhead, release, machineWait, startWait,
}: { now?: number; live?: boolean; expected?: Expectations; queueAhead?: number; release?: ReleaseState; machineWait?: string; startWait?: string } = {}) {
  const names = task.kind === 'research' ? researchStages : codeStages;
  const time = times(task, history, now, live, release);
  const ship = task.kind !== 'research' ? shipChecks(task, project, history, expected, release, now) : [];
  const verify = task.kind !== 'research' ? verifyChecks(task, project, history, expected, now) : [];
  const releasePending = terminal(task.state) && Boolean(release?.running) && !task.build;
  const current = history.current.stage;
  const currentIndex = (names as readonly Stage[]).indexOf(current);
  const total = { working_ms: 0, waiting_ms: 0 };
  const stages = names.map((name, index) => {
    const { working_ms, waiting_ms } = time.get(name) ?? { working_ms: 0, waiting_ms: 0 };
    total.working_ms += working_ms;
    total.waiting_ms += waiting_ms;
    const state = stageState(task, name, current, index < currentIndex, history.visited.has(name), history.quick, releasePending);
    const checks = name === 'Verify' ? verify : name === 'Ship' ? ship : undefined;
    const check = checks?.find(item => item.status === 'running');
    const test = check?.key === 'tests' || check?.key === 'landing-tests' ? history.gates.get(check.key === 'tests' ? 'tests' : 'landing:tests') : undefined;
    const left = test && checkTiming(test, expected.checks.get(test.landing ? 'landing:tests' : 'tests'), now).remaining_ms;
    const releaseReason = releasePending && !release?.command_started ? 'Waiting to start the release build.' : undefined;
    const activity = history.activity;
    const activityReason = state === 'in progress' && activity && (activity.data.wait_kind || /^(?:waiting|paused)\b/i.test(activity.text)) &&
      !history.runs.some(run => run.process_started && run.process_started >= activity.t) ? oneLine(activity.text) : undefined;
    const queued = queueReason(task, queueAhead, live);
    const reason = name === current ? startWait ?? waitingReason(task, state) ?? stageMachineWait(state, machineWait) ??
      (name === 'Verify' && !activity?.data.wait_kind ? queued ?? activityReason : activityReason ?? queued) ?? releaseReason : undefined;
    const run = history.runs.findLast(run => {
      const at = timestamp(run.process_started ?? run.started);
      return (name === current && at >= history.current.from || history.slots.some(slot => slot.stage === name && at >= slot.from && at < slot.until))
        && (state !== 'in progress' || live && !run.ended && Boolean(run.process_pid));
    });
    const holder = state === 'waiting on you' || name === 'You' ? 'you'
      : run && !reason ? { agent: run.agent, model: run.model } : 'foreman';
    const label = stageLabel(name, state, reason, history.quick, working_ms, check ? check.name + (left && left > 0 ? ', ' + (left < 60000 ? 'less than a minute' : minutes(left) + ' min') + ' left' : '')
      : name === 'Build' && activity?.text.startsWith('Getting the project ready') ? 'Getting the project ready' : undefined);
    return { name, state, label, holder, working_ms, waiting_ms, waiting_reason: reason,
      timing_live: live && history.work.some(interval => interval.until === undefined && interval.from <= now),
      queue_ms: history.slots.concat({ ...history.current, until: now })
        .filter(slot => slot.stage === name && isStartWait(slot))
        .reduce((sum, slot) => sum + Math.max(0, slot.until - slot.from - working(history.work, slot.from, slot.until, live)), 0),
      ...(name === 'Ship' && history.landedAt && { landed_at: history.landedAt, landing_attempts: history.landingAttempts }),
      queue_ahead: name === current && (reason || queueAhead) ? queueAhead : undefined,
      expected_ms: unfinished(state) ? expected.stages.get(name) : undefined,
      checks, ...(name === 'Verify' && { fix_rounds: task.gates?.reduce((sum, gate) => sum + gate.rounds, 0) ?? 0 }) };
  });
  return { stages, current_stage: current, stage_time: total, batch_activity: batchWait(task) };
}

export const isStageTelemetry = (event: TaskEvent) => event.type.startsWith('stage-');

export function taskActivity(events: TaskEvent[], history: boolean) {
  const activity = events.filter(event => !isStageTelemetry(event));
  const runStart = activity.findLastIndex(event => event.type === 'run-started');
  return {
    events: history ? activity : activity.filter((event, i) => event.type === 'escalated' || event.type === 'jira-updated' || i > runStart && event.type === 'share'),
    latest_activity: activity.findLast(event => event.type === 'activity')?.text,
    latest_events: activity.slice(-4),
  };
}

export class TaskStages {
  #events = new Map<string, Promise<TaskEvent[]>>();
  #runs = new Map<string, Promise<RunReceipt[]>>();
  #history = new Map<string, { updated: string; value: Promise<{ history: History; events: TaskEvent[]; runs: RunReceipt[] }> }>();
  #expected = new Map<string, Map<string, Expectations>>();
  #dirty = new Set<string | undefined>();
  #refresh?: ReturnType<typeof setTimeout>;
  #refreshing = false;
  #started = false;
  #store: ForemanStore;
  #live: (id: string) => boolean;
  #workerWait: (id: string) => string | undefined;
  constructor(store: ForemanStore, live: (id: string) => boolean, workerWait: (id: string) => string | undefined = () => undefined) {
    this.#workerWait = workerWait;
    this.#store = store;
    this.#live = live;
  }

  changed(change: Change) {
    if (change.activity) return;
    const id = change.taskId;
    if (!id) {
      if (change.external && (!change.project || change.path.endsWith('/tasks'))) {
        this.#events.clear(); this.#runs.clear(); this.#history.clear(); this.#expected.clear();
        this.#schedule(change.project);
      }
      return;
    }
    const directory = change.external && !/\.[^/]+$/.test(change.path);
    const eventsChanged = directory || Boolean(change.event) || change.path.endsWith('/events.jsonl');
    const runsChanged = directory || change.path.endsWith('/receipt.json');
    if (!eventsChanged && !runsChanged && !change.path.endsWith('/task.md')) return;
    if (!change.external && change.event?.type === 'created') {
      this.#events.set(id, Promise.resolve([change.event]));
      this.#runs.set(id, Promise.resolve([]));
    } else {
      if (eventsChanged) this.#events.delete(id);
      if (runsChanged) this.#runs.delete(id);
    }
    this.#history.delete(id);
    if (!change.countersOnly) this.#schedule(change.project ?? id.replace(/-\d+$/, ''));
  }

  #read<T>(cache: Map<string, Promise<T>>, id: string, load: () => Promise<T>) {
    const cached = cache.get(id);
    if (cached) return cached;
    const value = load();
    cache.set(id, value);
    void value.catch(() => { if (cache.get(id) === value) cache.delete(id); });
    return value;
  }

  records(id: string) {
    return Promise.all([
      this.#read(this.#events, id, () => this.#store.readEvents(id)),
      this.#read(this.#runs, id, () => this.#store.readRuns(id)),
    ]);
  }

  history(task: Readonly<Task>) {
    const cached = this.#history.get(task.id);
    if (cached?.updated === task.updated) return cached.value;
    const value = this.records(task.id).then(([events, runs]) => ({ history: stageHistory(task, events, runs), events, runs }));
    this.#history.set(task.id, { updated: task.updated, value });
    void value.catch(() => { if (this.#history.get(task.id)?.value === value) this.#history.delete(task.id); });
    return value;
  }

  async workingTime(task: Readonly<Task>, from: number, until: number) {
    const { history } = await this.history(task);
    return working(history.work, from, until, this.#live(task.id));
  }

  start() {
    this.#started = true;
    this.#schedule();
  }

  stop() {
    this.#started = false;
    clearTimeout(this.#refresh);
    this.#dirty.clear();
  }

  #schedule(project?: string) {
    if (!this.#started) return;
    this.#dirty.add(project);
    if (this.#refreshing) return;
    clearTimeout(this.#refresh);
    this.#refresh = setTimeout(() => { void this.#rebuild(); }, 1000).unref();
  }

  async #rebuild() {
    this.#refreshing = true;
    const dirty = [...this.#dirty];
    this.#dirty.clear();
    try {
      const projects = dirty.includes(undefined) ? (await this.#store.listProjects()).map(project => project.id) : dirty;
      for (const id of projects) {
        if (!id || !this.#started) continue;
        try {
          const finished = await this.#store.listTaskSummaries(id, task => task);
          const groups = Map.groupBy(finished.filter(task => task.state === 'done'), estimateKey);
          const table = new Map<string, Expectations>();
          for (const [key, candidates] of groups) {
            if (candidates.length < 5) continue;
            const samples = [];
            for (const task of candidates.slice(0, 20)) {
              if (!this.#started) return;
              samples.push({ task, history: (await this.history(task)).history });
            }
            table.set(key, estimates(samples));
          }
          if (!this.#dirty.has(id) && !this.#dirty.has(undefined)) this.#expected.set(id, table);
        } catch {
          this.#expected.delete(id);
        }
      }
    } catch {
      // Estimates are optional while project records are unavailable.
    } finally {
      this.#refreshing = false;
      if (this.#dirty.size) this.#schedule(this.#dirty.values().next().value);
    }
  }

  async #release(project: Project, feature: boolean) {
    if (!project.release?.trim()) return;
    const path = await this.#store.path('projects', project.id, feature ? 'feature-release.json' : 'release.json');
    const state = await textFile(path, 'null').then(source => JSON.parse(source) as ReleaseState | null).catch(() => null);
    return state && Array.isArray(state.tasks) && state.since ? state : undefined;
  }

  #queueAhead(task: Readonly<Task>, records: Readonly<Task>[], queued: Map<string, number>, live: boolean) {
    return queued.get(task.id) ?? (task.state === 'landing' && !live ? records.filter(row => row.state === 'landing' &&
      landingKey(row) === landingKey(task) && landingOrder(row, task) < 0).length : undefined);
  }

  rows<T>(tasks: Readonly<Task>[], base: (task: Readonly<Task>) => T, records: Readonly<Task>[]) {
    const queued = queuedBuildsAhead(new Set(tasks.filter(task => this.#live(task.id)).map(task => task.id)));
    const jobs = machineJobs(this.#store), now = Date.now();
    return tasks.map(task => {
      const live = this.#live(task.id);
      return { ...base(task), ...stageSummary(task, live, this.#queueAhead(task, records, queued, live),
        this.#expected.get(task.project)?.get(estimateKey(task)), pressureWait(jobs, task.id, now)) };
    });
  }

  #waits(records: Readonly<Task>[], jobs: ReturnType<typeof machineJobs>) {
    return startWaits(this.#store, records, jobs, async task => {
      const { history, events } = await this.history(task);
      const event = events.findLast(event => timestamp(event.t) >= history.current.from && event.type === 'activity' &&
        !event.data.command && !/^\s*[$>]/.test(event.text));
      if (event) return oneLine(event.text);
    });
  }

  async board<T>(overview: { needs_you: Readonly<Task>[]; recent: Readonly<Task>[] }, base: (task: Readonly<Task>) => T, records: Readonly<Task>[], today: number, now = Date.now()) {
    const jobs = machineJobs(this.#store);
    const waitFor = this.#waits(records, jobs);
    const moving = records.filter(task => !task.needs_you && !task.backlog &&
      (['inbox', 'planning', 'queued', 'setup', 'running', 'checking', 'landing'].includes(task.state) ||
        task.kind === 'research' && task.state === 'ready'));
    const finished = records.filter(task => task.state === 'done' && !task.declined && !task.unlanded && timestamp(task.updated) >= today);
    const queued = queuedBuildsAhead(new Set(moving.filter(task => this.#live(task.id)).map(task => task.id)));
    const projects = new Map<string, Promise<Project>>();
    const row = async (task: Readonly<Task>) => {
      const live = this.#live(task.id);
      const expected = this.#expected.get(task.project)?.get(estimateKey(task));
      const queueAhead = this.#queueAhead(task, records, queued, live);
      const machineWait = pressureWait(jobs, task.id, now);
      const worker = awaitingStart(task) ? this.#workerWait(task.id) : undefined;
      let start_blocker: StartBlocker | undefined;
      const startWait = awaitingStart(task) && (!live || worker)
        ? await waitFor(task, worker, machineWait, undefined, blocker => { start_blocker = blocker; }) : undefined;
      if (startWait || task.state === 'queued' && !live) {
        const { stages } = stageSummary(task, live, queueAhead, expected, machineWait, startWait);
        return { ...base(task), start_blocker, stages: stages.map(stage => ({ ...stage, current: stage.state === 'in progress' || Boolean(startWait && stage.waiting_reason), is_testing: false })),
          stage_since: task.updated, landed_at: undefined };
      }
      let project = projects.get(task.project);
      if (!project) projects.set(task.project, project = this.#store.getProject(task.project));
      const [{ history }, config] = await Promise.all([this.history(task), project]);
      const result = taskStages(task, config, history, { live, expected, now, queueAhead, machineWait });
      return {
        ...base(task), stage_time: result.stage_time,
        stages: result.stages.map(({ checks, ...stage }) => ({ ...stage,
          ...(stage.name === history.current.stage && { current: true }),
          is_testing: live && checks?.some(check => ['tests', 'landing-tests'].includes(check.key) && check.status === 'running'),
          remaining_ms: (checks?.find(check => check.status === 'running' && 'remaining_ms' in check) as { remaining_ms?: number } | undefined)?.remaining_ms ??
            (stage.state === 'in progress' && stage.expected_ms !== undefined ? Math.max(0, stage.expected_ms - stage.working_ms) : undefined),
        })),
        stage_since: new Date(history.current.from).toISOString(),
        landed_at: task.state === 'done' ? new Date(history.ended ?? timestamp(task.updated)).toISOString() : undefined,
      };
    };
    const [needs_you, running, landed] = await Promise.all([
      Promise.all(overview.needs_you.map(row)),
      Promise.all(moving.map(row)),
      Promise.all(finished.map(row)),
    ]);
    return { needs_you, running, recent: this.rows(overview.recent.slice(0, 5), base, records),
      landed: landed.filter(task => timestamp(task.landed_at) >= today && timestamp(task.landed_at) <= now),
      mac: {
        tests: running.filter(task => task.stages.some(stage => stage.current && stage.is_testing)).length,
        agents: running.filter(task => task.stages.some(stage => stage.current && typeof stage.holder === 'object')).length,
      },
    };
  }

  async detail(task: Readonly<Task>, now = Date.now()) {
    const live = this.#live(task.id);
    const [project, { history, events, runs }, records] = await Promise.all([
      this.#store.getProject(task.project), this.history(task),
      awaitingStart(task) ? this.#store.listTaskSummaries(undefined, row => row) : task.state === 'landing' && !live ? this.#store.listTaskSummaries(task.project, row => row) : [],
    ]);
    const release = task.state === 'done' && task.landed_commit ? await this.#release(project, Boolean(task.feature)) : undefined;
    const currentRelease = release?.tasks.includes(task.id) &&
      (!release.commits?.[task.id] || release.commits[task.id] === task.landed_commit) ? release : undefined;
    const line = task.state === 'landing' && records.length ? baseCheckLandingQueue(records, { has: id => this.#live(id) }).line(task) : [];
    const index = line.findIndex(other => other.id === task.id);
    const landing_position = index < 0 ? undefined : { place: index + 1, behind: line[index - 1]?.title };
    const queueAhead = landing_position ? index : this.#queueAhead(task, records, queuedBuildsAhead(new Set(live ? [task.id] : [])), live);
    const expected = this.#expected.get(task.project)?.get(estimateKey(task));
    const jobs = machineJobs(this.#store);
    const machineWait = pressureWait(jobs, task.id, now);
    const worker = awaitingStart(task) ? this.#workerWait(task.id) : undefined;
    let landing_wait_tasks: Pick<Task, 'id' | 'title'>[] | undefined;
    const startWait = awaitingStart(task) && (!live || worker)
      ? await this.#waits(records, jobs)(task, worker, machineWait, tasks => { landing_wait_tasks = tasks; }) : undefined;
    const landed_at = task.state === 'done' ? events.findLast(event => event.data?.action === 'landed')?.t : undefined;
    return { staged: { ...taskStages(task, project, history, { now, live, expected, queueAhead, release: currentRelease, machineWait, startWait }), landed_at, landing_wait_tasks }, events, runs, landing_position };
  }
}
