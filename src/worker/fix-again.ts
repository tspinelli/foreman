import type { ForemanStore, Project, Task, TaskEvent } from '../core/index.ts';
import { dependencyRequest } from '../core/package-requests.ts';
import { quickChangePathExit } from './config.ts';
import { git } from './git.ts';
import type { Context } from './index.ts';
import type { MergeHost } from './landing.ts';

const parentLink = /^This came back after ([\w-]+-\d+) \(/m;
const requestedChanges = (event: TaskEvent) => event.data.action === 'request-changes' ||
  event.type === 'queued' && event.data.from === 'ready';

export function isFixAgain(task: Task, events: TaskEvent[]) {
  return parentLink.test(task.request) || events.some(requestedChanges);
}

export function pendingOwnerRevision(events: TaskEvent[]) {
  const event = events.findLast(event => requestedChanges(event) || event.data.to === 'planning');
  return event && requestedChanges(event) ? event : undefined;
}

export function ownerRevisionNeedsPlan(project: Project, revision: TaskEvent) {
  const note = String(revision.data.note ?? '');
  const planRequest = /\b(?:full process|(?:give|write|make|draft|prepare|propose|revise|change|update|show|send|need|want|would like|request|ask for) (?:me )?(?:a |the |another )?(?:(?:new|detailed|full|written) )*plan|plan (?:it|this|the|first|before|(?:these|those) changes))\b/i;
  const nativeWork = /\b(?:native (?:code|module|build|dependency|view|Swift|Kotlin)|(?:iOS|Android) (?:target|build|configuration|manifest)|Android activit(?:y|ies)|iOS (?:app )?extensions?|(?:Swift|Kotlin) (?:view|code|module))\b/i;
  const paths = note.match(/[\w./-]+(?:\.[\w-]+|\/[\w.-]+)|\b(?:Makefile|Dockerfile)\b/g) ?? [];
  return Boolean(dependencyRequest(note) ||
    planRequest.test(note) || nativeWork.test(note) || paths.some(path => quickChangePathExit(project, path)));
}

export function directOwnerFix(project: Project, events: TaskEvent[], revision: TaskEvent) {
  return Boolean(!project.fast_lane?.off && String(revision.data.note ?? '').trim()) &&
    !events.some(event => event.type === 'approved' && !event.data.auto) &&
    !ownerRevisionNeedsPlan(project, revision);
}

type Attempt = { label: string; title: string; changes: string; note: string };

export async function earlierAttempts(store: ForemanStore, task: Task, events: TaskEvent[], signal: AbortSignal): Promise<Attempt[]> {
  if (!isFixAgain(task, events)) return [];
  const attempts: Attempt[] = [];
  const repo = task.worktree ?? (await store.getProject(task.project)).repo;
  async function changes(commits: string[]) {
    const stats = [];
    for (const commit of commits) {
      if (!/^[a-f\d]{4,64}$/i.test(commit)) { stats.push('changes unavailable'); continue; }
      try { stats.push(await git(repo, ['show', '--stat', '--diff-merges=first-parent', '--format=%h %s', commit, '--'], signal)); }
      catch { signal.throwIfAborted(); stats.push(commit + ': changes unavailable'); }
    }
    return stats.join('\n') || 'changes unavailable';
  }

  async function rejectedRuns(current: Task, history: TaskEvent[]) {
    const notes = history.filter(requestedChanges);
    if (!notes.length) return;
    const runs = (await store.readRuns(current.id).catch(() => [])).filter(r => r.step === 'code' || r.chat_step === 'code');
    let start = '', number = 0;
    for (const event of notes) {
      const group = runs.filter(r => r.started > start && r.started <= event.t);
      for (const run of group.length ? group : [undefined]) {
        attempts.push({ label: current.id + ' attempt ' + ++number, title: current.title,
          changes: await changes(run?.commits ?? []), note: String(event.data.note ?? event.text) });
      }
      start = event.t;
    }
  }

  const seen = new Set([task.id]);
  let request = task.request;
  for (let link = parentLink.exec(request); link && !seen.has(link[1]); link = parentLink.exec(request)) {
    const id = link[1];
    seen.add(id);
    const record = await store.getTask(id).catch(() => undefined);
    const parent = record?.project === task.project ? record : undefined;
    const note = request.slice(0, link.index).trim();
    if (parent) await rejectedRuns(parent, await store.readEvents(id).catch(() => []));
    attempts.push({ label: id, title: parent?.title ?? '', changes: await changes(parent?.landed_commit ? [parent.landed_commit] : []), note });
    // Reopen embeds the old request, which preserves older links even if a task record is missing.
    request = parent?.request ?? request.slice(request.indexOf('\n', link.index) + 1);
  }
  await rejectedRuns(task, events);
  return attempts;
}

export async function planAttempts(store: ForemanStore, task: Task, signal: AbortSignal) {
  return earlierAttempts(store, task, await store.readEvents(task.id), signal);
}

export function fixAgainPlanPrompt(attempts: Attempt[]) {
  return 'Before proposing any code, put ## Root cause in plan_markdown and cite evidence (file:line, a specific build setting and value, a quoted log line or a named screenshot). In ## Earlier attempts name every attempt by its exact label and explain why each failed. If the evidence cannot establish the cause, choose outcome decision.\n' + attemptList(attempts);
}

function attemptList(attempts: Attempt[]) {
  return attempts.map(a => `Attempt: ${a.label}\n${a.title}\n${a.changes}\nOwner feedback: ${a.note}`).join('\n\n');
}

export function fixAgainCriticPrompt(attempts: Attempt[]) {
  return 'For a Fix again code plan, return a finding if the evidence does not support the root cause or the plan fails to explain why any listed attempt did not work.\n' + attemptList(attempts);
}

export const fixAgainCodePrompt = 'If the owner reported a visible problem on a phone, tablet or simulator, the first line of the result summary must be exactly "Not verified on a device or simulator". Give the owner the Try it check for that symptom.';
export const screenProofPrompt = 'For a visible problem on a device or simulator, return screen_proof_flow as inline Maestro YAML or a project-relative .maestro/ flow present on both copies. Start with the app already open, navigate with taps, waits or scrolling, and end with takeScreenshot: screen-proof. Do not launch the app, clear state, change settings or use scripts or external subflows.';
export const nativeBuildCheck = 'For mobile changes relying on a native-backed component, prop or module, confirm its native code is in the iOS or Android build (pod, target membership or build flag). State how you confirmed it, or return a blocking finding.';

type Plan = { outcome: string; plan_markdown: string };
export function rootCauseFindings(value: Plan, attempts: Attempt[]) {
  const findings: NonNullable<Task['plan_findings']> = [];
  if (!attempts.length || value.outcome !== 'code') return findings;
  const sections = value.plan_markdown.split(/^##[ \t]+/m).slice(1);
  const section = (title: string) => sections.find(s => s.split('\n', 1)[0].trim().toLowerCase() === title)?.split('\n').slice(1).join('\n') ?? '';
  const fileLine = /(?:[\w./-]+\.[\w-]+|\b(?:Podfile|Makefile|Dockerfile))(?::L?\d+|#L\d+|,?\s+line\s+\d+)/i;
  const setting = /\b[\w.]+[ \t]*=[ \t]*[\w"'-]+/;
  const log = /\blog(?: line)?[^\n]*?[`"“][^\n`"”]+[`"”]|\b(?:error|warning|fatal):[ \t]+\S/i;
  const screenshot = /\S+\.(?:png|jpe?g|webp|heic)\b/i;
  if (![fileLine, setting, log, screenshot].some(reference => reference.test(section('root cause')))) {
    findings.push({ problem: 'Root cause is missing evidence.', suggestion: 'Cite a file and line, build setting and value, log line or screenshot in ## Root cause.' });
  }
  const earlier = section('earlier attempts');
  const hasExplanation = /\p{L}{2,}/u.test(earlier.replace(/\b[\w-]+-\d+(?: attempt \d+)?\b/g, ''));
  for (const { label } of attempts) {
    const reference = new RegExp('\\b' + label + '(?![\\w-]| attempt \\d)');
    if (!hasExplanation || !reference.test(earlier)) {
      findings.push({ problem: 'Missing explanation for ' + label + '.', suggestion: 'Name this attempt and explain its failure in ## Earlier attempts.' });
    }
  }
  return findings;
}

export async function fixAgainStop(host: Pick<MergeHost, 'save' | 'move'>, ctx: Context, value: Plan, attempts: Attempt[]) {
  const missing = rootCauseFindings(value, attempts);
  if (!missing.length) return false;
  await host.save(ctx, task => ({ ...task, plan: '' }));
  await host.move(ctx, 'stuck', 'Fix again plan has no root cause with evidence or does not explain earlier attempts: ' + missing.map(f => f.problem).join(' '));
  return true;
}
