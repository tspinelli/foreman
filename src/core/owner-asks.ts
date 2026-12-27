import { createHash } from 'node:crypto';
import type { Action, Task, TaskEvent } from './types.ts';
import { normalise, normaliseReason, stuckReason } from './stuck-reasons.ts';

export const defaults = {
  ask: 're-plan-with-answers', decide: 'checks', 'plan-ready': 'queue',
  'plan-stale': 'replan', 'plan-wrong': 'circling', stuck: {
    prepare: 'adopt-generated', proposals: 'circling', 'no-change': 'circling', push: 'circling',
    'dependency-base': 'circling', 'changed-after-review': 'circling',
    'merge-sensitive': 'circling', merge: 'circling', 'landing-git': 'circling',
    secrets: 'circling', 'secrets-scan': 'circling',
    'absorbed-work': 'circling', 'fork-point': 'circling', 'arbiter-final': 'circling',
    'root-cause': 'circling', 'fix-no-change': 'circling', 'fix-rounds': 'circling', 'after-merge': 'circling',
    'plan-risk-increased': 'ask',
    'low-risk-review': 'circling', 'high-risk-provider': 'circling',
    'check-setup': 'circling', 'withheld-tracked': 'circling', 'withheld-history': 'circling',
    restart: 'circling', busy: 'circling', 'base-moved': 'circling', 'base-self': 'circling', 'push-moved': 'circling', network: 'circling',
    'package-fact': 'ask',
    'agent-capacity': 'circling', 'agent-network': 'circling',
    layout: 'circling', snapshots: 'circling', budget: 'circling', 'tests-budget': 'circling', 'too-large': 'circling', waiting: 'circling', mismatch: 'circling', other: 'circling',
  },
} as const;
export const featureReviewDefault = 'Wait for Accept and land on the checked feature diff.';
export const launchCheckText = 'Needs a release build launch check';
export type AskKind = keyof typeof defaults;
export const askActions = Object.keys(defaults) as AskKind[];
export const ownerResponses: Action[] = ['answer', 'approve', 'approve-later', 'change-plan', 'request-changes', 'retry', 'more-budget', 'choose', 'resolve-myself', 'use-resolution', 'accept-anyway'];
const instructionActions: Action[] = ['answer', 'change-plan', 'request-changes'];
type Copy = { head: string; base: string; dirty: boolean };
export type OwnerAsk = { kind: AskKind; key: string; reason: string; copy: Copy; default?: string; circling?: boolean; quiet?: boolean };

export function makeAsk(kind: AskKind, task: Task, note: string, copy: Copy): OwnerAsk {
  let reason = note;
  let key: string;
  switch (kind) {
    case 'ask':
      reason = (task.questions ?? []).join('\n');
      key = JSON.stringify((task.questions ?? []).map(normalise).sort());
      break;
    case 'decide':
      reason = task.decision!.headline ?? task.decision!.report;
      // A decision is its headline, its question (the report) and its choices, so two decisions that share a headline never match.
      key = JSON.stringify([normalise(task.decision!.headline ?? ''), normalise(task.decision!.report ?? ''), (task.decision!.choices ?? []).map(choice => normalise(choice.label) + '\n' + normalise(choice.effect)).sort()]);
      break;
    case 'plan-ready':
    case 'plan-wrong':
      reason = task.plan;
      key = createHash('sha256').update(reason).digest('hex').slice(0, 16);
      break;
    case 'plan-stale':
      reason = 'The plan predates a change to how tasks run.';
      key = kind;
      break;
    case 'stuck':
      key = stuckReason(note).key + ':' + normaliseReason(note);
      break;
  }
  return { kind, key, reason, copy };
}

// Events saved before asks were recorded carry no data.ask or data.action. Read their kind and owner action from the event
// type. Only a stuck event that saved its head and reason is evidence of the same ask on the same copy. Any other old ask
// counts as a changed copy, so missing history never stands in for the owner's answer.
const legacyKinds: Record<string, AskKind> = { stuck: 'stuck', 'decision-needed': 'decide', 'plan-stale': 'plan-stale' };
function legacyAsk(event: TaskEvent): (Omit<OwnerAsk, 'copy'> & { copy?: Partial<Copy> }) | undefined {
  const kind = legacyKinds[event.type];
  if (!kind || event.data.action || !event.data.to) return;
  const note = String(event.data.note ?? event.text);
  const known = kind === 'stuck' && typeof event.data.head === 'string' && event.data.head;
  return { kind, reason: note, key: kind === 'stuck' ? stuckReason(note).key + ':' + normaliseReason(note) : kind,
    copy: known ? { head: event.data.head as string } : undefined };
}
const legacyActions: Record<string, Action> = { decided: 'choose', approved: 'approve', retried: 'retry', 'manual-resolution': 'resolve-myself' };
function ownerAction(event: TaskEvent) {
  if (event.data.action || !event.data.to) return event.data.action as Action | undefined;
  if (event.type === 'plan-started') return event.data.from === 'questions' ? 'answer' : event.data.from === 'plan-ready' ? 'change-plan' : undefined;
  return event.type === 'queued' && event.data.from === 'ready' ? 'request-changes' : legacyActions[event.type];
}

const answer = (event: TaskEvent) => event.data.action + '\n' + normalise(String(event.data.note ?? ''));

export function guard(events: TaskEvent[], ask: OwnerAsk) {
  let original: TaskEvent | undefined, response: TaskEvent | undefined, tried = '', circle: TaskEvent | undefined, waiting = false;
  for (const event of events) {
    const prior = event.data.ask ?? legacyAsk(event);
    if (prior) {
      const sameCopy = Boolean(prior.copy) && (prior.copy!.base === undefined
        ? prior.copy!.head === ask.copy.head
        : prior.copy!.head === ask.copy.head && prior.copy!.base === ask.copy.base && prior.copy!.dirty === ask.copy.dirty);
      if (!sameCopy) {
        original = response = circle = undefined;
        tried = '';
      }
      waiting = sameCopy && prior.kind === ask.kind && prior.key === ask.key;
      if (waiting) {
        original ??= event;
        if (prior.default) tried = prior.default;
        if (prior.circling) circle = event;
      }
    } else if (event.data.from && event.data.to) {
      const action = ownerAction(event);
      if (waiting && !event.data.auto && ownerResponses.includes(action as Action)) {
        // A changed answer supersedes the earlier one and restarts the default; the same answer again changes nothing.
        if (!response || answer(response) !== answer({ ...event, data: { ...event.data, action } })) {
          if (response) { tried = ''; circle = undefined; }
          response = { ...event, data: { ...event.data, action } };
        }
      }
      // New owner instructions given to a different stop supersede this ask's earlier answer, so the next ask is fresh.
      else if (!waiting && original && !event.data.auto && instructionActions.includes(action as Action)) {
        original = response = circle = undefined;
        tried = '';
      }
      waiting = false;
    }
  }
  const name = ask.kind === 'stuck' ? defaults.stuck[stuckReason(ask.reason).key as keyof typeof defaults.stuck] ?? defaults.stuck.other : defaults[ask.kind];
  return { original, response, tried, circle, next: circle ? 'quiet' : tried ? 'circling' : response ? name : 'ask' };
}

export function circlingText(original: TaskEvent, current: OwnerAsk, tried: string, events: TaskEvent[]) {
  const prior = (original.data.ask ?? legacyAsk(original)) as OwnerAsk;
  const diagnosis = events.findLast(event => ['operator-repair', 'operator-stopped'].includes(event.type));
  return ['Foreman is going in circles on this task', 'First ask (' + original.t + '): ' + prior.reason,
    'Current ask (' + new Date().toISOString() + '): ' + current.reason, 'Tried: ' + (tried || 'nothing safe to try'),
    'Operator diagnosis: ' + (diagnosis?.text || 'No diagnosis recorded.')].join('\n');
}
