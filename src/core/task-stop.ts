import { randomUUID } from 'node:crypto';
import type { Budget, Task, TaskEvent, TransitionResult } from './types.ts';

export const restartStop = 'Foreman restarted during this task.';
export const busyStop = 'The Mac stayed too busy to retry the check.';
export const landingCheckStop = 'The checks failed after merging newer work:';
export const movedLandingStop = 'The push was rejected: The base moved while Foreman was landing.';
export const movedBaseStop = 'The base moved while Foreman was checking.';
export const landingNetworkRecovered = 'The network was down; landed after it came back.';
const networkError = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset by peer|temporary failure in name resolution|could not resolve host:\s*\S+|failed to connect to \S+ port 443\b)/i;

export function networkErrorLine(output: string) {
  return output.split(/\r?\n/).find(line => networkError.test(line))?.trim();
}

export function waitingForLandingNetwork(task: Task | undefined, now = Date.now()) {
  return task?.state === 'landing' && (task.worker?.landing_network_retry?.at ?? 0) > now;
}

type Hiccup<Step> = {
  kind: string;
  label: string;
  line: RegExp | ((reason: string) => boolean);
  steps: readonly Step[];
  gaveUp?: (reason: string, n: number, earlier: TaskEvent) => string;
};

type StopStep = {
  text: (reason: string, t: string) => string;
  event?: string;
  wait?: keyof typeof waits;
  delay?: number;
  data?: TaskEvent['data'];
};
type StopHiccup = Hiccup<StopStep> & {
  runs: 'stop';
  when?: (task: Task) => boolean;
  more?: Partial<Budget>;
  reasonKey?: 'budget' | 'after-merge';
  landingNetwork?: true;
  perIncident?: true;
  gaveUpData?: TaskEvent['data'];
};
type OperatorStep = {
  text: (action: string, label: string) => string;
  action?: string;
  wait?: 'project idle';
};
type OperatorHiccup = Hiccup<OperatorStep> & {
  runs: 'operator';
  when: (task: Task, details?: { source: string }) => boolean;
  remedy: 'repair' | 'retry';
  recheck?: true;
  gaveUp: NonNullable<Hiccup<OperatorStep>['gaveUp']>;
};

const waits = {
  'agent delay': (task: Task, t: string, _n: number, step: StopStep): Partial<Task> => {
    const since = Date.parse(t);
    return { worker: { ...task.worker!, pause: {
      agent: task.agent, kind: 'limit', since, until: since + step.delay!, retry: true, reason: step.text('', t),
    } } };
  },
  'agent fallback': (task: Task): Partial<Task> => ({ worker: { ...task.worker!, capacity_fallback: true } }),
  'landing delay': (task: Task, t: string, n: number, step: StopStep): Partial<Task> => ({
    landing: task.landing ?? { checks_pending: false },
    worker: { ...task.worker!, landing_network_retry: { attempts: n + 1, at: Date.parse(t) + step.delay! } },
  }),
};

const append = (line: string) => (reason: string) => `${reason.replace(/\s+/g, ' ').replace(/(?<![.!?])$/, '.')} ${line}`;
const networkStop = (reason: string) =>
  /^(Couldn't (?:finish the task|get the project ready):|Couldn't merge:(?! the latest | it conflicts with newer work)|The push was rejected:)/.test(reason) &&
  networkError.test(reason);
const networkLabel = 'Temporary connection failure';
const retryClock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
const agentDelays = (message: string): StopStep[] => [1, 3, 10].map(minutes => ({
  wait: 'agent delay', delay: minutes * 60_000,
  text: (_, t) => `${message}; trying again at ${retryClock.format(Date.parse(t) + minutes * 60_000).toLowerCase()}.`,
}));
const awayFromLanding = (task: Task) => task.state !== 'landing';
const operatorRetry = (action: string, label: string) => `Foreman repaired this itself: ${action} because ${label}.`;
const operatorGaveUp = (reason: string, _n: number, earlier: TaskEvent) =>
  `The same problem came back. On ${earlier.t}: ${earlier.text} Current diagnosis: ${reason}`;
const hasResult = (task: Task) => Boolean(task.worker?.result);

const rows = [
  { kind: 'time-budget', label: 'Ran out of budget', line: /^Ran out of its time budget(?:\.|$)/, runs: 'stop', reasonKey: 'budget', more: { minutes: 45 },
    steps: [{ text: append('Gave the task 45 more minutes and tried again.') }] },
  { kind: 'token-budget', label: 'Ran out of budget', line: /^Ran out of its token budget(?:\.|$)/, runs: 'stop', reasonKey: 'budget', more: { tokens: 2_000_000 },
    steps: [{ text: append('Gave the task two million more tokens and tried again.') }] },
  { kind: 'restart', label: 'Foreman restarted during the task', line: reason => reason.startsWith(restartStop), runs: 'stop',
    steps: [{ text: append('Picked up the interrupted task again.') }] },
  { kind: 'busy', label: 'The Mac was too busy to retry', line: reason => reason.startsWith(busyStop), runs: 'stop',
    steps: [{ text: append('Put the check back in line to try again.') }] },
  { kind: 'base-moved', label: 'The base moved during the task', line: reason => reason.startsWith(movedBaseStop), runs: 'stop',
    steps: [], gaveUp: append('Choose Try again to check the task again, or cancel the task.') },
  { kind: 'landing-check-fix', label: 'Checks failing after merging newer work', reasonKey: 'after-merge', line: reason => reason.startsWith(landingCheckStop), runs: 'stop',
    when: task => task.state === 'landing' && Boolean(task.landing?.failed_check),
    steps: [{ event: 'hiccup-retried', text: append('Queued one automatic fix using the merged check failure.') }],
    gaveUp: reason => `${reason} The automatic fix already ran. Choose Try again to renew the allowance, or cancel the task.` },
  { kind: 'push-moved', label: 'The base moved while Foreman was landing', line: reason => reason.startsWith(movedLandingStop), runs: 'stop',
    steps: [{ event: 'landing-retry', data: { attempt: 1 }, text: append('Tried again on the latest work.') }] },
  { kind: 'agent-capacity', label: 'The model is at capacity', runs: 'stop', when: awayFromLanding, perIncident: true,
    line: /^Couldn't finish the task: (?:Selected model is at capacity|API Error: (?:(?:Repeated )?529|Overloaded))\b/i,
    steps: [...agentDelays('The model is at capacity'), { wait: 'agent fallback', data: { wait_kind: 'queue' },
      text: () => "The model was still at capacity after 1, 3 and 10 minutes. Foreman will run this step with the other provider's model." }],
    gaveUp: append('The model was still at capacity after Foreman retried and tried the other provider. Choose Try again later, or cancel the task.') },
  { kind: 'agent-network', label: 'The agent lost its network connection', runs: 'stop', when: awayFromLanding, perIncident: true,
    line: /^Couldn't finish the task: (?:stream disconnected before completion|(?:Connection failed: )?error sending request|Reconnecting\.\.\. waiting for network|API Error: Connection error|Unable to connect to API|Request timed out)\b/i,
    steps: agentDelays('The agent lost its network connection'),
    gaveUp: append("The connection still failed after retries at 1, 3 and 10 minutes. Check this Mac's internet connection, then choose Try again.") },
  { kind: 'network', label: networkLabel, line: networkStop, runs: 'stop', when: task => task.state === 'landing', landingNetwork: true,
    steps: [
      { wait: 'landing delay', delay: 30_000, text: () => 'The network is down. Foreman will try landing again in about 30 seconds.' },
      { wait: 'landing delay', delay: 180_000, text: () => 'The network is down. Foreman will try landing again in about 3 minutes.' },
    ],
    gaveUp: reason => `${reason} The network still did not respond after two retries. Check your connection, then choose ${reason.startsWith('The push was rejected:') ? 'Push again' : 'Try again'}.`,
    gaveUpData: { landing_network: 'exhausted' } },
  { kind: 'network', label: networkLabel, line: networkStop, runs: 'stop',
    steps: [{ text: append('Tried again after a temporary connection failure.') }] },
  { kind: 'project-setup', label: 'Project setup', line: /^Couldn't get the project ready:/i, runs: 'operator', remedy: 'repair',
    when: (_, details) => details?.source === 'preparation',
    steps: [{ action: 'retry preparation', wait: 'project idle', text: operatorRetry }], gaveUp: operatorGaveUp },
  { kind: 'foreman-check', label: "Foreman's check", line: /^Foreman's check failed at/i, runs: 'operator', remedy: 'repair', recheck: true,
    when: (_, details) => details?.source === 'check',
    steps: [{ wait: 'project idle', text: operatorRetry }], gaveUp: operatorGaveUp },
  { kind: 'check-unavailable', label: "The check couldn't run", line: /^The check itself couldn't run:/, runs: 'operator', remedy: 'retry',
    when: hasResult, steps: [{ action: 'retry checks', text: operatorRetry }], gaveUp: operatorGaveUp },
  { kind: 'unrelated-failures', label: 'Failures outside this change',
    line: reason => /still fails after two fix attempts/i.test(reason) && reason.includes('Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.'),
    runs: 'operator', remedy: 'retry', when: hasResult, steps: [{ action: 'retry checks', text: operatorRetry }], gaveUp: operatorGaveUp },
] as const satisfies readonly (StopHiccup | OperatorHiccup)[];

export const hiccups: readonly (StopHiccup | OperatorHiccup)[] = rows;
type StopKind = Extract<typeof rows[number], { runs: 'stop' }>['kind'];

function matches(row: StopHiccup | OperatorHiccup, reason: string) {
  return row.line instanceof RegExp ? row.line.test(reason) : row.line(reason);
}

export function stopHiccup(reason: string, task?: Task) {
  // History can classify the stop by its text. Retrying it also requires an eligible task.
  return hiccups.find((row): row is StopHiccup & { kind: StopKind } =>
    row.runs === 'stop' && matches(row, reason) && (!task || !row.when || row.when(task)));
}

export function hiccup(reason: string) {
  return stopHiccup(reason)?.kind;
}

export function operatorHiccup(reason: string) {
  return hiccups.find((row): row is OperatorHiccup => row.runs === 'operator' && matches(row, reason));
}

export function attemptStart(history: TaskEvent[]) {
  return history.findLastIndex(event => event.type === 'retried' && event.data.action === 'retry' && !event.data.auto) + 1;
}

function progress({ type, data }: TaskEvent) {
  return (typeof data.to === 'string' && data.to !== data.from) ||
    type === 'gate-finished' || type === 'review-independence' || type === 'plan-critic';
}

export function retryKind(event: TaskEvent) {
  // Older landing retries shared the final-check kind.
  return event.type === 'landing-retry' && event.data.hiccup === 'base-moved' ? 'push-moved' : event.data.hiccup;
}

export function nextTry<Step>(row: Hiccup<Step> & { runs: 'stop' | 'operator'; landingNetwork?: true }, history: TaskEvent[], from = attemptStart(history)) {
  let n = 0, earlier: TaskEvent | undefined, operatorKind: string | undefined;
  for (let i = from; i < history.length; i++) {
    const event = history[i];
    if (row.runs === 'operator' && event.type === 'stuck') operatorKind = operatorHiccup(event.text)?.kind;
    if (!event.data.auto || Boolean(event.data.landing_network) !== Boolean(row.landingNetwork)) continue;
    // Repairs recorded before they carried a hiccup kind belong to the preceding stop.
    const kind = retryKind(event) ?? (event.type === 'operator-repair' ? operatorKind : undefined);
    if (kind !== row.kind) continue;
    earlier ??= event;
    n++;
  }
  return { n, step: row.steps.at(n), earlier };
}

export function retryLandingCheck(fix: NonNullable<NonNullable<Task['landing']>['failed_check']>): Partial<Task> {
  return { landing: undefined, base: fix.base, worker: { epoch: randomUUID(), spent_ms: 0, tokens: 0,
    landing_fix: fix, pending_fix: { kind: 'check', gate: fix.gate, extra: fix.extra } } };
}

export function taskStop(task: Task, stop: Extract<TransitionResult, { ok: true }>, history?: TaskEvent[]): Extract<TransitionResult, { ok: true }> {
  if (!history || !task.worker || task.merge_review || task.landing?.review_head || task.resolve_files || (task.snapshot_update?.inspect || task.snapshot_update?.state === 'started')) return stop;
  const reason = stop.task.needs_you_reason, row = stopHiccup(reason, task);
  if (!row) return stop;
  const from = row.perIncident ? Math.max(attemptStart(history), history.findLastIndex(progress) + 1) : attemptStart(history);
  const { n, step, earlier } = nextTry(row, history, from);
  if (!step) {
    const next = row.more ? 'Give it more time' : task.landing && reason.startsWith('The push was rejected:') ? 'Push again' : 'Try again';
    const detail = row.gaveUp?.(reason, n, earlier!) ?? `${reason} This happened again after Foreman tried once on its own. Earlier: ${earlier!.text} Recommended: choose ${next} if you want to continue, or cancel the task.`;
    return { ...stop, task: { ...stop.task, needs_you_reason: detail }, event: { ...stop.event, text: detail, data: { ...stop.event.data, ...row.gaveUpData } } };
  }

  const { t } = stop.event;
  if (row.kind === 'landing-check-fix') return {
    ok: true,
    task: { ...stop.task, ...retryLandingCheck(task.landing!.failed_check!), state: 'queued', needs_you: false, needs_you_reason: '' },
    event: { ...stop.event, type: step.event ?? 'hiccup-retried', text: step.text(reason, t),
      data: { ...stop.event.data, action: 'retry', to: 'queued', hiccup: row.kind, auto: true } },
  };
  const budget = { minutes: task.budget.minutes + (row.more?.minutes ?? 0), tokens: task.budget.tokens + (row.more?.tokens ?? 0) };
  return {
    ok: true,
    task: { ...task, budget, updated: t, needs_you: false, needs_you_reason: '', circling_warning: undefined, ...(step.wait && waits[step.wait](task, t, n, step)) },
    event: { t, type: step.event ?? 'hiccup-retried', text: step.text(reason, t),
      data: { hiccup: row.kind, auto: true, from: task.state, to: task.state, ...(row.landingNetwork && { landing_network: true, note: reason }), ...step.data } },
  };
}
