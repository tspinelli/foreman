import type { Task, TaskEvent, TransitionResult } from './types.ts';

export const restartStop = 'Foreman restarted during this task.';
export const busyStop = 'The Mac stayed too busy to retry the check.';
export const movedLandingStop = 'The push was rejected: The base moved while Foreman was landing.';
export const movedBaseStop = 'The base moved while Foreman was checking.';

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
      /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset by peer|temporary failure in name resolution)\b/i.test(reason)) return 'network';
}

export function taskStop(task: Task, stop: Extract<TransitionResult, { ok: true }>, history?: TaskEvent[]): Extract<TransitionResult, { ok: true }> {
  const reason = stop.task.needs_you_reason;
  const kind = hiccup(reason);
  if (!kind || !history || !task.worker || task.merge_review || task.landing?.review_head || task.resolve_files || (task.snapshot_update?.inspect || task.snapshot_update?.state === 'started')) return stop;
  const earlier = history.find(event => {
    // Older landing retries shared the final-check kind.
    const previousKind = event.type === 'landing-retry' && event.data.hiccup === 'base-moved' ? 'push-moved' : event.data.hiccup;
    return event.data.auto && previousKind === kind;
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
