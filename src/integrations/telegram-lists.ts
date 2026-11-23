import type { Agent, ForemanStore, Project, Task } from '../core/index.ts';
import type { Secrets } from '../core/settings.ts';
import { overlapHold, type Worker } from '../worker/index.ts';
import { modelRule } from '../worker/config.ts';

export type Live = ReturnType<Worker['live']>;
export const kinds = ['running', 'needs', 'backlog', 'next', 'status'] as const;
export type Kind = typeof kinds[number];
export function parseRequest(input: string): { kind: Kind | 'start' | 'card' | 'stop' | 'tobacklog'; phrase?: boolean; arg: string } | undefined {
  const text = input.trim().toLowerCase().replace(/[?!.]+$/, '').replace(/’/g, "'");
  const command = /^\/(running|needs|backlog|next|status|stop|backlog[_-]task|start[_-]task)(?:@\w+)?(?:\s+(.+))?$/.exec(text);
  if (command) return { kind: command[1].startsWith('start') ? 'start' : /^backlog[_-]/.test(command[1]) ? 'tobacklog' : command[1] as Kind | 'stop', arg: command[2]?.trim() || '' };
  const stop = /^(?:please )?(?:stop|pause) (.+?)(?: and (?:put|move) it back (?:on|in|to) the backlog)?$/.exec(text);
  if (stop) return { kind: 'stop', arg: stop[1], phrase: true };
  const ref = /^(start\s+)?((?:[a-z0-9]+-)?0*\d{1,4})$/.exec(text);
  if (ref) return { kind: ref[1] ? 'start' : 'card', arg: ref[2] };
  const phrases: Record<string, Kind> = { "what's running": 'running', 'what is running': 'running', 'in progress': 'running', 'what needs me': 'needs', 'waiting on me': 'needs', backlog: 'backlog', 'show the backlog': 'backlog', "what's next": 'next', 'what is next': 'next', 'up next': 'next', status: 'status' };
  if (Object.hasOwn(phrases, text)) return { kind: phrases[text], arg: '' };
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
const rank = (a: Task, b: Task) => (a.rank ?? Infinity) - (b.rank ?? Infinity);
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
  const waiting = [...tasks].reverse().sort(rank).filter(t => workingState(t) && !active.has(t.id) && !inBacklog(t));
  const backlog = tasks.filter(inBacklog).sort((a,b) => rank(a,b) || a.created.localeCompare(b.created));
  const priority = ['stuck', 'questions', 'decision', 'plan-ready', 'ready'];
  const needs = tasks.filter(t => t.needs_you || t.state === 'stuck').sort((a,b) => priority.indexOf(a.state) - priority.indexOf(b.state) || a.updated.localeCompare(b.updated));
  return { dependencyFor, reason, working, waiting, backlog, needs, since, free, capacity, off: !live || live.closed };
}

type Board = Awaited<ReturnType<typeof collect>>;
type Section = [string, Task[], (t: Task) => string];
export function render(kind: Kind, board: Board, projects: Project[], requested: number, escape: (s: string) => string) {
  const { working, waiting, needs, backlog, reason } = board;
  const running: Section = ['Working now', working, t => (t.state === 'inbox' ? 'planning' : t.state === 'queued' ? 'running' : t.state) + ', ' + Math.max(0, Math.floor((Date.now() - board.since.get(t.id)!) / 60000)) + ' min'];
  const queue: Section = ['Waiting to start', waiting, t => reason(t) || 'about to start'];
  const owner: Section = ['Needs you', needs, t => t.title + ' — ' + (t.needs_you_reason || t.state)];
  const saved: Section = ['Backlog', backlog, t => t.size + ' · ' + t.title + ' — ' + (reason(t) || 'ready to start')];
  const next: Section = ['Next', waiting.filter(t => !reason(t)), t => 'starts next · ' + t.title];
  const canStart: Section = ['Could start now from the backlog', backlog.filter(t => !reason(t)), saved[2]];
  const held: Section = ['Waiting to start', waiting.filter(t => reason(t)), queue[2]];
  const sections = { running: [running, queue], needs: [owner], backlog: [saved], next: [next, held, canStart], status: [running, queue, owner, saved, next] }[kind];
  const total = sections.reduce((n,s) => n + s[1].length, 0);
  const pages = kind === 'status' ? 1 : Math.max(1, Math.ceil(total / 10));
  const page = Math.max(0, Math.min(requested, pages - 1));
  const lines: string[] = [], items: Task[] = [];
  if (board.off) lines.push("Foreman isn't running tasks right now. Its worker is off on the Mac.");
  else if (kind === 'next') lines.push(board.free ? board.free + ' task slots free.' : 'All ' + board.capacity + ' slots busy. The next task starts when one finishes.');
  let offset = 0;
  for (const [heading, tasks, detail] of sections) {
    const rows = kind === 'status' ? tasks.slice(0, 3) : tasks.filter((_,i) => Math.floor((i + offset) / 10) === page);
    offset += tasks.length;
    if (!rows.length && tasks.length) continue;
    lines.push('<b>' + heading + '</b> (' + tasks.length + ')');
    if (!tasks.length) lines.push('None.');
    const groups = Map.groupBy(rows, t => t.project);
    for (const [id, group] of groups) {
      if (projects.length > 1) lines.push('<b>' + escape(projects.find(p => p.id === id)!.name.slice(0,80)) + '</b>');
      for (const t of group) {
        lines.push(escape(t.id + ' ' + detail(t).replace(/\s+/g,' ').slice(0, kind === 'status' ? 130 : 220)));
        items.push(t);
      }
    }
  }
  if (pages > 1) lines.push('Page ' + (page + 1) + ' of ' + pages + (total > (page+1)*10 ? ' · and ' + (total-(page+1)*10) + ' more' : ''));
  lines.push('<i>Updated ' + new Date().toLocaleTimeString() + '</i>');
  return { text: lines.join('\n'), items, pages, page };
}
