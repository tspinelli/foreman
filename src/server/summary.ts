import { agents, providerLines } from './providers.ts';
import { providerName, providerState } from '../worker/providers.ts';
import type { Agent } from '../core/index.ts';
import { waitingItems, dueNotices, type SentNotices } from './waiting.ts';
import { readHealth } from './health.ts';
import { stuckReason } from '../core/stuck-reasons.ts';
import { lastSweep } from '../worker/cleanup.ts';
import { tuningJournal, tuningLines } from './tuning.ts';
import { readFile, stat } from 'node:fs/promises';
import { atomicWrite, withLock, ForemanError } from '../core/index.ts';
import { textFile } from '../core/files.ts';
import { projectConnections, providerNoticeDestinations } from '../core/settings.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { html, type Telegram } from '../integrations/telegram.ts';

type Item = Pick<Task, 'id' | 'title' | 'project' | 'kind'>;
type Waiting = Item & { state: string; reason: string };
export interface Summary {
  providers?: ReturnType<typeof providerLines>;
  health?: { failing: number; warning: number; first: string; line: string };
  cli_updates: string[];
  rework?: { tasks: number; events: number; top: { label: string; count: number } };
  cleanup?: { freed: number };
  tuning_changes: { project: string; text: string }[];
  updates: { commit: string; tasks: Item[]; at: string }[]; tuning: string[]; since: string; finished: (Item & { jira_key?: string })[]; waiting: Waiting[]; stuck: Waiting[]; running: number;
  releases: { project: string; build: string; at: string }[]; tokens: { new: number; runs: number };
  by_project: { project: string; finished: number; waiting: number; tokens: number }[];
}

/** Event times distinguish completion from a later edit to an already finished task. */
export async function summary(store: ForemanStore, since?: string | null, now = new Date(), project?: string, outstanding = false): Promise<Summary> {
  const start = since == null ? now.getTime() - 16 * 3600000 : Date.parse(since);
  if (since != null && !/^\d{4}-\d{2}-\d{2}T/.test(since) || !Number.isFinite(start) || start > now.getTime()) throw new ForemanError('Use an ISO time before now for the summary.');
  const result: Summary = { cli_updates: [], updates: [], tuning_changes: [], tuning: [], since: new Date(start).toISOString(), finished: [], waiting: [], stuck: [], running: 0, releases: [], tokens: { new: 0, runs: 0 }, by_project: [] };
  const recent = (time: string) => Date.parse(time) >= start && Date.parse(time) <= now.getTime();
  try {
    const update = JSON.parse(await readFile(await store.path('self-update.json'), 'utf8'));
    if (update.state === 'applied' && recent(update.at) && (!project || update.project === project)) result.updates.push({ commit: update.current, tasks: update.tasks.map((t: Item) => ({ ...t, project: update.project })), at: update.at });
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  result.providers = providerLines(await providerState(store, await store.readSettings()));
  const waiting = await waitingItems(store, project, now);
  const issues = (await readHealth(store, waiting)).items.filter(i => (i.status === 'warn' || i.status === 'fail') && (!project || !i.project || i.project === project));
  if (issues.length) {
    const failed = issues.filter(i => i.status === 'fail'), warning = issues.length - failed.length;
    const item = failed[0] ?? issues[0], first = item.title + ': ' + item.message;
    const counts = [failed.length && failed.length + (failed.length === 1 ? ' failure' : ' failures'), warning && warning + (warning === 1 ? ' warning' : ' warnings')].filter(Boolean);
    result.health = { failing: failed.length, warning, first, line: 'Health: ' + counts.join(', ') + ' — ' + first + ' Open Settings → Health check.' };
  }
  const cli = JSON.parse(await textFile(await store.path('cli-updates.json'), '{}'));
  for (const event of cli.history ?? []) if (recent(event.at)) result.cli_updates.push(event.text);
  const cleaned = await lastSweep(store);
  const freed = project ? cleaned.projects?.[project] ?? 0 : cleaned.freed;
  if (cleaned.at && recent(cleaned.at) && freed > 1073741824) result.cleanup = { freed };
  const tasks = (await store.listTasks(project)).sort((a, b) => a.id.localeCompare(b.id));
  const finishedAt = new Map<string, number>();
  const reasons = new Map<string, { label: string; count: number }>();
  for (const task of tasks) {
    const item = { id: task.id, title: task.title, project: task.project, ...(task.kind ? { kind: task.kind } : {}) }, events = await store.readEvents(task.id);
    const stops = events.filter(e => e.type === 'stuck' && recent(e.t));
    for (const e of stops) {
      const { key, label } = stuckReason(e.text);
      const reason = reasons.get(key) ?? { label, count: 0 };
      reason.count++;
      reasons.set(key, reason);
      result.rework ??= { tasks: 0, events: 0, top: reason };
      result.rework.events++;
      if (reason.count > result.rework.top.count) result.rework.top = reason;
    }
    if (stops.length) result.rework!.tasks++;
    const completed = events.filter(e => ['ready', 'done'].includes(e.type) || ['ready', 'done'].includes(String(e.data.to)));
    if ((task.kind === 'research' ? task.state === 'done' : ['ready', 'done'].includes(task.state)) && (completed.length ? completed.some(e => recent(e.t)) : recent(task.updated))) {
      result.finished.push({ ...item, ...(task.jira_key ? { jira_key: task.jira_key } : {}) });
      finishedAt.set(task.id, completed.length ? Math.max(...completed.filter(e => recent(e.t)).map(e => Date.parse(e.t))) : Date.parse(task.updated));
    }
    if (task.needs_you || task.state === 'stuck') {
      const reached = events.filter(e => e.data.to === task.state || e.type === task.state);
      if (outstanding || (reached.length ? recent(reached.at(-1)!.t) : recent(task.updated))) (task.state === 'stuck' ? result.stuck : result.waiting).push({ ...item, state: task.state, reason: task.needs_you_reason });
    }
    if (['planning', 'queued', 'running', 'checking', 'landing'].includes(task.state)) result.running++;
  }
  result.finished.sort((a, b) => finishedAt.get(b.id)! - finishedAt.get(a.id)!);
  const usage = (await store.readUsage({ project })).filter(u => recent(u.ended ?? u.started));
  result.tokens = { new: usage.reduce((n, u) => n + u.tokens.input - u.tokens.cached + u.tokens.output, 0), runs: usage.length };
  for (const p of (await store.listProjects()).filter(p => !project || p.id === project)) {
    for (const entry of (await tuningJournal(store, p.id)).history.filter(h => !h.undone && recent(h.when))) {
      const lines = tuningLines(p.name, entry);
      result.tuning.push(...lines);
      result.tuning_changes.push(...lines.map(line => ({ project: p.id, text: line.slice(p.name.length + 2).replace(/\. Undo in Project settings\.$/, '') })));
    }
    let release, at = '';
    try { const file = await store.path('projects', p.id, 'release.json'); release = JSON.parse(await readFile(file, 'utf8')); at = (await stat(file)).mtime.toISOString(); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    // The release writer persists its final state on completion; `since` is its start time.
    if (release?.ok && !release.running && recent(at)) result.releases.push({ project: p.id, build: release.build, at });
    const row = { project: p.id, finished: result.finished.filter(t => t.project === p.id).length, waiting: [...result.waiting, ...result.stuck].filter(t => t.project === p.id).length, tokens: usage.filter(u => u.project === p.id).reduce((n, u) => n + u.tokens.input - u.tokens.cached + u.tokens.output, 0) };
    if (row.finished || row.waiting || row.tokens || result.releases.some(r => r.project === p.id)) result.by_project.push(row);
  }
  return result;
}

export function message(s: Summary, period: string): string {
  // Leave room for every category in Telegram's one-message limit, including the project prefix.
  const group = <T extends Item>(label: string, items: T[], line: (t: T) => string) => items.length ? [[`<b>${label}</b> · ${items.length} ${items.length === 1 ? 'task' : 'tasks'}`, ...items.slice(0, 3).map(t => '• ' + line(t)), ...(items.length > 3 ? [`<i>And ${items.length - 3} more. Open the board to see them.</i>`] : [])].join('\n')] : [];
  const short = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  const lines = [
    ...(s.providers ?? []).map(row => html(row.text)),
    ...(s.health ? [html(s.health.line)] : []),
    ...(s.rework ? [`${s.rework.tasks} ${s.rework.tasks === 1 ? 'task' : 'tasks'} got stuck ${period}. Most frequent reason: ${html(short(s.rework.top.label, 100))} (${s.rework.top.count} ${s.rework.top.count === 1 ? 'event' : 'events'}).`] : []),
    ...group('Finished', s.finished, t => html(short(t.title, 140)) + (t.jira_key ? ' (' + html(short(t.jira_key, 30)) + ')' : '')),
    ...group('Waiting for you', s.waiting, t => `<b>${html(short(t.title, 140))}</b>\n  ${html(short(t.reason, 180))}`),
    ...group('Stuck', s.stuck, t => `<b>${html(short(t.title, 140))}</b>\n  ${html(short(t.reason, 180))}`),
    ...s.updates.map(u => [
      u.tasks.length === 1 ? `Now running: ${html(short(u.tasks[0].title, 140))}` :
        u.tasks.length ? `Foreman updated: ${u.tasks.length} tasks now running` : "Foreman updated: The latest changes are now running.",
      ...u.tasks.slice(0, 5).map(t => `• ${html(short(t.title, 140))} (http://127.0.0.1:4317/t/${encodeURIComponent(t.id)})`),
      ...(u.tasks.length > 5 ? [`and ${u.tasks.length - 5} more`] : []),
    ].join('\n')),
    ...(s.cleanup ? [`Cleaned up ${(s.cleanup.freed / 1073741824).toFixed(1)} GB of old build folders.`] : []),
    ...s.cli_updates.map(html),
    ...s.tuning.map(html),
    ...s.releases.map(r => `Build ${html(r.build || '(number unknown)')} cut.`),
    ...(s.tokens.new || s.tokens.runs ? [`<i>${s.tokens.new.toLocaleString('en-US')} new tokens used in ${s.tokens.runs} ${s.tokens.runs === 1 ? 'run' : 'runs'}.</i>`] : []),
  ];
  return lines.length ? '<b>Morning summary</b>\n\n' + lines.join('\n\n') : '';
}
interface Digest { projects: Record<string, { day: string; at: string }> }
const localDay = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

export class MorningSummary {
  store: ForemanStore; telegram: Telegram;
  #timer?: ReturnType<typeof setInterval>;
  beforeSend?: () => Promise<unknown>;
  board?: { connected(): boolean; update(lines: ReturnType<typeof providerLines>): void };
  constructor(store: ForemanStore, telegram: Telegram, beforeSend?: () => Promise<unknown>) { this.beforeSend = beforeSend; this.store = store; this.telegram = telegram; }
  start() { if (this.#timer) return; this.#timer = setInterval(() => { void this.tick().catch(() => {}); }, 60000); this.#timer.unref(); void this.tick().catch(() => {}); }
  stop() { clearInterval(this.#timer); this.#timer = undefined; }
  async tick(now = new Date()) {
    await this.notifyProviders();
    await this.notifyWaiting(now).catch(error => this.store.changes.emit('warning', 'Could not check waiting notices: ' + error.message));
    return this.#send(false, now);
  }
  async notifyWaiting(now: Date) {
    const path = await this.store.path('waiting-notices.json');
    await withLock(path, async () => {
      let complete = true;
      const hidden = new Set<string>();
      const items = await waitingItems(this.store, undefined, now, { hidden, onError() { complete = false; } });
      const sent: SentNotices = JSON.parse(await textFile(path, '{}'));
      if (complete) {
        const active = new Set(items.map(item => item.id));
        const gone = Object.keys(sent).filter(id => !active.has(id) && !hidden.has(id));
        for (const id of gone) delete sent[id];
        if (gone.length) await atomicWrite(path, JSON.stringify(sent));
      }
      for (const { item, phase, text } of dueNotices(items, sent, now, 'http://127.0.0.1:' + (process.env.FOREMAN_PORT || '4317'))) {
        if (!(await projectConnections(this.store, item.project)).telegram.paired) continue;
        // Reserve before delivery, as for the daily digest.
        (sent[item.id] ??= {})[phase] = now.toISOString();
        await atomicWrite(path, JSON.stringify(sent));
        try { await this.telegram.sendProjectMessage(item.project, text); }
        catch { this.store.changes.emit('warning', 'Telegram could not deliver the waiting notice for ' + item.id); }
      }
    });
  }
  async notifyProviders() {
    const destinations = await providerNoticeDestinations(this.store);
    if (!destinations.size && !this.board?.connected()) return;
    const path = await this.store.path('provider-notices.json');
    await withLock(path, async () => {
      const state = await providerState(this.store, await this.store.readSettings());
      const lines = providerLines(state);
      this.board?.update(lines);
      if (!destinations.size) return;
      const sent: Record<string, Partial<Record<Agent, boolean>>> = JSON.parse(await textFile(path, '{}'));
      for (const [destination, project] of destinations) {
        for (const agent of agents) {
          const outage = lines.find(row => row.agent === agent);
          if (Boolean(sent[destination]?.[agent]) === Boolean(outage)) continue;
          const text = outage?.text ?? providerName(agent) + ' is available again.';
          try {
            if (!await this.telegram.sendProjectMessage(project, text)) continue;
          } catch { continue; }
          sent[destination] ??= {};
          sent[destination][agent] = Boolean(outage);
          await atomicWrite(path, JSON.stringify(sent));
        }
      }
    });
  }
  async sendNow() { return this.#send(true, new Date()); }
  async #send(manual: boolean, now: Date) {
    const path = await this.store.path('digest.json');
    return withLock(path, async () => {
      const time = (await this.store.readSettings()).morning_summary ?? '08:00';
      if (!manual && (!time || now.getHours() * 60 + now.getMinutes() < Number(time.slice(0, 2)) * 60 + Number(time.slice(3)))) return { sent: 0 };
      const state: Digest = JSON.parse(await textFile(path, '{"projects":{}}'));
      let checked = false;
      let sent = 0, failed = 0;
      for (const p of await this.store.listProjects()) {
        const previous = state.projects[p.id];
        if (!manual && previous?.day === localDay(now) || !(await projectConnections(this.store, p.id)).telegram.paired) continue;
        if (!manual && !checked) { await this.beforeSend?.(); checked = true; }
        const yesterday = new Date(now); yesterday.setDate(yesterday.getDate() - 1); yesterday.setHours(Number((time || '08:00').slice(0, 2)), Number((time || '08:00').slice(3)), 0, 0);
        const report = await summary(this.store, manual ? undefined : previous?.at ?? yesterday.toISOString(), now, p.id, true);
        const text = message(report, manual ? 'in the last 16 hours' : previous ? 'since the last summary' : 'since yesterday');
        if (!manual) {
          // Reserve before the network call: a restart after Telegram accepts must not send twice.
          // An interrupted/failed delivery is not retried automatically; Send it now remains available.
          state.projects[p.id] = { day: localDay(now), at: now.toISOString() };
          await atomicWrite(path, JSON.stringify(state, null, 2) + '\n');
        }
        if (text) try { if (await this.telegram.sendProjectMessage(p.id, text, { html: true })) sent++; } catch { failed++; }
      }
      return { sent, ...(failed ? { failed } : {}) };
    });
  }
}
