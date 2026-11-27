import type { Task, TaskEvent, TransitionResult } from './types.ts';

export const restartStop = 'Foreman restarted during this task.';
export const busyStop = 'The Mac stayed too busy to retry the check.';
export const movedLandingStop = 'The push was rejected: The base moved while Foreman was landing.';
export const movedBaseStop = 'The base moved while Foreman was checking.';
export const landingNetworkRecovered = 'The network was down; landed after it came back.';
const landingNetworkDelays = [30_000, 180_000];
const networkError = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset by peer|temporary failure in name resolution|could not resolve host:\s*\S+|failed to connect to \S+ port 443\b)/i;

export function networkErrorLine(output: string) {
  return output.split(/\r?\n/).find(line => networkError.test(line))?.trim();
}

export function waitingForLandingNetwork(task: Task | undefined, now = Date.now()) {
  return task?.state === 'landing' && (task.worker?.landing_network_retry?.at ?? 0) > now;
}

const remedies = {
  'time-budget': 'Gave the task 45 more minutes and tried again.',
  'token-budget': 'Gave the task two million more tokens and tried again.',
  restart: 'Picked up the interrupted task again.',
  busy: 'Put the check back in line to try again.',
  'base-moved': 'Tried again on the latest work.',
  'push-moved': 'Tried again on the latest work.',
  network: 'Tried again after a temporary connection failure.',
} as const;

export function hiccup(reason: string): keyof typeof remedies | undefined {
  if (/^Ran out of its time budget(?:\.|$)/.test(reason)) return 'time-budget';
  if (/^Ran out of its token budget(?:\.|$)/.test(reason)) return 'token-budget';
  if (reason.startsWith(restartStop)) return 'restart';
  if (reason.startsWith(busyStop)) return 'busy';
  if (reason.startsWith(movedBaseStop)) return 'base-moved';
  if (reason.startsWith(movedLandingStop)) return 'push-moved';
  if (/^(Couldn't (?:finish the task|get the project ready):|Couldn't merge:(?! the latest | it conflicts with newer work)|The push was rejected:)/.test(reason) &&
      networkError.test(reason)) return 'network';
}

export function taskStop(task: Task, stop: Extract<TransitionResult, { ok: true }>, history?: TaskEvent[]): Extract<TransitionResult, { ok: true }> {
  const reason = stop.task.needs_you_reason;
  const kind = hiccup(reason);
  if (!kind || !history || !task.worker || task.merge_review || task.landing?.review_head || task.resolve_files || (task.snapshot_update?.inspect || task.snapshot_update?.state === 'started')) return stop;
  if (kind === 'network' && task.state === 'landing') {
    const attempts = task.worker.landing_network_retry?.attempts ?? 0;
    const delay = landingNetworkDelays[attempts];
    if (delay === undefined) {
      const detail = `${reason} The network still did not respond after two retries. Check your connection, then choose ${reason.startsWith('The push was rejected:') ? 'Push again' : 'Try again'}.`;
      return { ...stop, task: { ...stop.task, needs_you_reason: detail }, event: { ...stop.event, text: detail, data: { ...stop.event.data, landing_network: 'exhausted' } } };
    }
    return {
      ok: true,
      task: { ...task, landing: task.landing ?? { checks_pending: false }, updated: stop.event.t, needs_you: false, needs_you_reason: '', circling_warning: undefined,
        worker: { ...task.worker, landing_network_retry: { attempts: attempts + 1, at: Date.parse(stop.event.t) + delay } } },
      event: { t: stop.event.t, type: 'hiccup-retried', text: `The network is down. Foreman will try landing again in ${attempts === 0 ? 'about 30 seconds' : 'about 3 minutes'}.`,
        data: { hiccup: kind, auto: true, from: task.state, to: task.state, landing_network: true, note: reason } },
    };
  }
  if (kind === 'base-moved') {
    const boundary = history.findLastIndex(event => event.type === 'retried' && event.data.action === 'retry' && !event.data.auto);
    const refreshes = history.slice(boundary + 1).filter(event => event.type === 'hiccup-retried' && event.data.hiccup === kind).length;
    if (task.base_check_priority) {
      const detail = `${reason} Foreman refreshed ${refreshes + 1} times this attempt, including one final refresh after waiting for other landings. Choose Try again to renew the allowance, or cancel the task.`;
      return { ...stop, task: { ...stop.task, needs_you_reason: detail }, event: { ...stop.event, text: detail, data: { ...stop.event.data, base_check_exhausted: true } } };
    }
    const waiting = refreshes >= 2;
    return {
      ok: true,
      task: { ...task, updated: stop.event.t, base_check_priority: waiting ? stop.event.t : undefined },
      event: { t: stop.event.t, type: waiting ? 'base-check-wait' : 'hiccup-retried',
        text: waiting ? `${reason} Waiting for earlier project landings before one final refresh and check.`
          : `${reason} Refreshing and checking again (automatic refresh ${refreshes + 1} of 2).`,
        data: { hiccup: kind, auto: true, from: task.state, to: task.state } },
    };
  }
  const earlier = history.find(event => {
    // Older landing retries shared the final-check kind.
    const previousKind = event.type === 'landing-retry' && event.data.hiccup === 'base-moved' ? 'push-moved' : event.data.hiccup;
    return event.data.auto && !event.data.landing_network && previousKind === kind;
  });
  if (earlier) {
    const next = kind.endsWith('-budget') ? 'Give it more time' : task.landing && reason.startsWith('The push was rejected:') ? 'Push again' : 'Try again';
    const detail = `${reason} This happened again after Foreman tried once on its own. Earlier: ${earlier.text} Recommended: choose ${next} if you want to continue, or cancel the task.`;
    return { ...stop, task: { ...stop.task, needs_you_reason: detail }, event: { ...stop.event, text: detail } };
  }

  const budget = {
    minutes: task.budget.minutes + (kind === 'time-budget' ? 45 : 0),
    tokens: task.budget.tokens + (kind === 'token-budget' ? 2000000 : 0),
  };
  const landingRace = kind === 'push-moved';
  return {
    ok: true,
    task: { ...task, budget, updated: stop.event.t, needs_you: false, needs_you_reason: '', circling_warning: undefined },
    event: { t: stop.event.t, type: landingRace ? 'landing-retry' : 'hiccup-retried', text: `${reason.replace(/\s+/g, ' ').replace(/(?<![.!?])$/, '.')} ${remedies[kind]}`,
      data: { hiccup: kind, auto: true, from: task.state, to: task.state, ...(landingRace ? { attempt: 1 } : {}) } },
  };
}
