import type { Agent, ForemanStore, Project, Task } from '../core/index.ts';
import type { Secrets } from '../core/settings.ts';
import { overlapHold, type Worker } from '../worker/index.ts';
import { modelRule } from '../worker/config.ts';

export type Live = ReturnType<Worker['live']>;
export function parseRequest(input: string): { kind: 'status' | 'card'; arg: string } | undefined {
  const command = /^\/(status|task)(?:@\w+)?(?:\s+([\s\S]+))?$/.exec(input.trim());
  if (command) return { kind: command[1] === 'task' ? 'card' : 'status', arg: command[2]?.trim().toLowerCase() || '' };
}
export function visibleProjects(projects: Project[], secrets: Secrets, sender: number) {
  return projects.filter(p => {
    const owner = secrets.projects?.[p.id]?.telegram?.owner_id;
    return owner === undefined || owner === sender;
  });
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
export async function collect(store: ForemanStore, projects: Project[], live?: Live, visible = projects) {
  const [all, settings, pauses] = await Promise.all([store.listTasks(), store.readSettings(), store.chatPauses()]);
  const tasks = all.filter(t => projects.some(p => p.id === t.project));
  const active = new Set(live?.active);
  const scheduled = all.map(t => active.has(t.id) && t.state === 'queued' ? { ...t, state: 'running' as const } : t);
  const capacity = settings.concurrency ?? 3;
  const free = Math.max(0, capacity - active.size - (live?.improvements ?? 0));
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
    const hold = overlapHold(t, scheduled, projects.find(p => p.id === t.project));
    if (hold) return 'waiting for ' + hold.task + ' (same files)';
    if (!live || live.closed) return 'worker is off on the Mac';
    if (!free) return 'all ' + capacity + ' task slots busy';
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
  const priority = ['stuck', 'questions', 'decision', 'plan-ready', 'ready'];
  const needs = tasks.filter(t => t.needs_you || t.state === 'stuck').sort((a,b) => priority.indexOf(a.state) - priority.indexOf(b.state) || a.updated.localeCompare(b.updated));
  return { reason, working, needs, since, off: !live || live.closed };
}

type Board = Awaited<ReturnType<typeof collect>>;
type Section = [string, Task[], (t: Task) => string];
export function render(board: Board, projects: Project[]) {
  const { working, needs } = board;
  const running: Section = ['Working now', working, t => (t.state === 'inbox' ? 'planning' : t.state === 'queued' ? 'running' : t.state) + ', ' + Math.max(0, Math.floor((Date.now() - board.since.get(t.id)!) / 60000)) + ' min'];
  const owner: Section = ['Needs you', needs, t => t.title + ' — ' + (t.needs_you_reason || t.state)];
  const lines: string[] = [];
  if (board.off) lines.push("Foreman isn't running tasks right now. Its worker is off on the Mac.");
  for (const [heading, tasks, detail] of [running, owner]) {
    const rows = tasks.slice(0, 3);
    lines.push(heading + ' (' + tasks.length + ')');
    if (!tasks.length) lines.push('None.');
    const groups = Map.groupBy(rows, t => t.project);
    for (const [id, group] of groups) {
      if (projects.length > 1) {
        lines.push(projects.find(p => p.id === id)!.name.slice(0, 80));
      }
      for (const t of group) {
        lines.push(t.id + ' ' + detail(t).replace(/\s+/g,' ').slice(0, 130));
      }
    }
  }
  return lines.join('\n');
}
