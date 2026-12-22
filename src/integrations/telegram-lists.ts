import type { Agent, ForemanStore, Project, Task } from '../core/index.ts';
import type { Worker } from '../worker/index.ts';
import { modelRule } from '../worker/config.ts';
import { agesInText, fitSections, heading, ownerSections, sections, taskItem, taskURL, telegramAge, telegramLine, waitStarted } from './telegram-presentation.ts';

export type Live = ReturnType<Worker['live']>;
export function parseRequest(input: string): { kind: 'status' | 'card'; arg: string } | undefined {
  const command = /^\/(status|task)(?:@\w+)?(?:\s+([\s\S]+))?$/.exec(input.trim());
  if (command) return { kind: command[1] === 'task' ? 'card' : 'status', arg: command[2]?.trim().toLowerCase() || '' };
}
export function scope(projects: Project[], filter: string, topic?: string) {
  if (!filter) return topic ? projects.filter(p => p.id === topic) : projects;
  for (const match of [(p: Project) => p.id, (p: Project) => p.name, (p: Project) => p.id.split('-')[0]]) {
    const found = projects.filter(p => match(p).toLowerCase() === filter.toLowerCase());
    if (found.length) return found;
  }
  return [];
}
export const inBacklog = (t: Task) => !!t.backlog && ['inbox', 'queued'].includes(t.state);
const workingState = (t: Task) => ['inbox', 'planning', 'queued', 'running', 'checking', 'landing'].includes(t.state);
export async function collect(store: ForemanStore, projects: Project[], live?: Live, visible = projects, includeWaits = false) {
  const [all, settings, pauses] = await Promise.all([store.listTasks(), store.readSettings(), store.chatPauses()]);
  const tasks = all.filter(t => projects.some(p => p.id === t.project));
  const active = new Set(live?.active);
  const scheduled = all.map(t => active.has(t.id) && t.state === 'queued' ? { ...t, state: 'running' as const } : t);
  const blocked = new Map<Agent, 'limit' | 'auth' | 'upgrade'>();
  function dependencyFor(t: Task) {
    const id = t.after?.find(id => all.find(other => other.id === id)?.state !== 'done');
    if (!id) return;
    const other = all.find(t => t.id === id);
    return other && visible.some(p => p.id === other.project) ? id : 'another task';
  }
  for (const pause of [...Object.values(pauses), ...all.map(t => t.worker?.pause?.reason ? undefined : t.worker?.pause)]) {
    if (pause && pause.until > Date.now() && (!blocked.has(pause.agent) || pause.kind !== 'limit')) blocked.set(pause.agent, pause.kind);
  }
  // Mirror the priority and eligibility checks in Worker.#pump, including provider fallback.
  function reason(t: Task, backlog = inBacklog(t)) {
    if (live?.chats.includes('task:' + t.id)) return 'waiting for its chat to finish';
    const dependency = dependencyFor(t);
    if (dependency && (backlog || t.state === 'queued' && (t.plan.trim() || t.kind === 'research'))) return 'waits for ' + dependency;
    if (backlog && tasks.some(b => b.kind === 'batch' && !['done', 'cancelled'].includes(b.state) && b.batch?.items.includes(t.id))) return 'in an open batch';
    if (!live || live.closed) return 'worker is off on the Mac';
    const pause = t.worker?.pause;
    if (pause?.reason && pause.until > Date.now()) return pause.reason;
    const project = projects.find(p => p.id === t.project)!;
    const step = t.kind === 'research' ? 'research' : t.kind === 'batch' || ['inbox', 'planning'].includes(t.state) ? 'plan' : 'code';
    const agent = modelRule(settings, project, step, t.size).agent;
    const block = pause && pause.until > Date.now() && pause.kind !== 'limit' ? pause.kind : blocked.get(agent);
    if (block && !['checking', 'landing'].includes(t.state) && (block !== 'limit' || blocked.size === 2)) return block === 'auth' ? 'waiting for sign-in on the Mac' : block === 'upgrade' ? 'waiting for an agent update on the Mac' : 'waiting for ' + (agent === 'claude' ? 'Claude' : 'Codex') + '’s limit to reset';
    if (live.paused) return 'Foreman is paused on the Mac';
    return '';
  }
  const working = tasks.filter(t => active.has(t.id) && workingState(t));
  const since = new Map(await Promise.all(working.map(async t => [t.id, Date.parse((await store.readEvents(t.id)).findLast(e => e.data.to === t.state)?.t ?? t.created)] as const)));
  working.sort((a, b) => since.get(a.id)! - since.get(b.id)!);
  const needs = tasks.filter(t => t.needs_you || t.state === 'stuck');
  const waiting = includeWaits ? new Map(await Promise.all(needs.map(async task => [
    task.id, waitStarted(task, await store.readEvents(task.id).catch(() => [])),
  ] as const))) : new Map<string, number>();
  needs.sort((a, b) => waiting.get(a.id)! - waiting.get(b.id)!);
  return { reason, working, needs, since, waiting, off: !live || live.closed };
}

type Board = Awaited<ReturnType<typeof collect>>;
export function render(board: Board, projects: Project[], origin: string) {
  const { working, needs } = board;
  const title = projects.length === 1 ? telegramLine(projects[0].name, 80) + ': ' : '';
  const count = needs.length === 1 ? '1 task needs you' : needs.length ? `${needs.length} tasks need you` : 'Nothing needs you';
  const first = heading(title + 'Status. ' + count);
  const row = (task: Task, detail: string, forReply = false) => {
    const project = projects.find(p => p.id === task.project)?.name ?? '';
    const context = projects.length > 1 ? telegramLine(project, 60) + '. ' : '';
    const description = context + detail + (forReply ? ' (' + task.id + ')' : '');
    return taskItem(task, taskURL(origin, task.id), description);
  };
  const now = Date.now();
  const owner = ownerSections(needs, task => {
    const age = telegramAge(now - (board.waiting.get(task.id) ?? Date.parse(task.updated)));
    const reason = telegramLine(agesInText(task.needs_you_reason), 100);
    return row(task, reason ? age + '. ' + reason : age, true);
  });
  const running = working.map(task => {
    const state = task.state === 'inbox' ? 'planning' : task.state === 'queued' ? 'running' : task.state;
    return row(task, state + ', ' + telegramAge(now - board.since.get(task.id)!));
  });
  const off = board.off ? "Foreman’s worker is off on the Mac." : '';
  return fitSections(sections(first, off), [...owner, ['Working now', running]], working.length ? '' : 'No tasks are running.');
}
