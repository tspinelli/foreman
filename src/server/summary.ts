import { agents, providerLines } from './providers.ts';
import { providerState } from '../worker/providers.ts';
import { Alerts } from './alerts.ts';
import { waitingItems, dueNotices, type SentNotices } from './waiting.ts';
import { readHealth } from './health.ts';
import { stuckReason } from '../core/stuck-reasons.ts';
import { lastSweep } from '../worker/cleanup.ts';
import { tuningJournal, tuningLines } from './tuning.ts';
import { readFile, stat } from 'node:fs/promises';
import { atomicWrite, withLock, ForemanError } from '../core/index.ts';
import { textFile } from '../core/files.ts';
import { boardOrigin, projectConnections } from '../core/settings.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { telegramBuild, telegramLine, telegramMinutes, telegramState, type Telegram } from '../integrations/telegram.ts';
import type { ReleaseState } from '../worker/release.ts';
import { TaskStages } from './task-stages.ts';
import { isSnoozed } from './snooze.ts';
import { lowRiskDigest } from './low-risk.ts';
import { httpsOrigin } from '../core/validation.ts';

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
    const release = await latestRelease(store, p.id);
    if (release && recent(release.at)) result.releases.push(release);
    const row = { project: p.id, finished: result.finished.filter(t => t.project === p.id).length, waiting: [...result.waiting, ...result.stuck].filter(t => t.project === p.id).length, tokens: usage.filter(u => u.project === p.id).reduce((n, u) => n + u.tokens.input - u.tokens.cached + u.tokens.output, 0) };
    if (row.finished || row.waiting || row.tokens || result.releases.some(r => r.project === p.id)) result.by_project.push(row);
  }
  return result;
}

export async function latestRelease(store: ForemanStore, project: string) {
  const file = await store.path('projects', project, 'release.json');
  try {
    const release = JSON.parse(await readFile(file, 'utf8'));
    if (release?.ok && !release.running) return { project, build: release.build as string, at: release.finished || (await stat(file)).mtime.toISOString() };
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
}

async function morningMessage(store: ForemanStore, stages: TaskStages, project: { id: string; name: string }, now: Date) {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  const recent = (at: string) => Date.parse(at) >= +yesterday && Date.parse(at) <= +now;
  const releases = await Promise.all(['release.json', 'feature-release.json'].map(async name => {
    const file = await store.path('projects', project.id, name);
    const state = JSON.parse(await textFile(file, 'null')) as ReleaseState | null;
    const history = state?.history ?? (state?.ok && !state.running ? [{ build: state.build, at: state.finished ?? (await stat(file)).mtime.toISOString() }] : []);
    return { state, history };
  }));
  const builds = releases.flatMap(({ history }) => history.filter(entry => recent(entry.at)))
    .sort((a, b) => a.at.localeCompare(b.at)).map(({ build }) => telegramBuild(build));
  const tokens = new Map<string, number>();
  for (const run of await store.readUsage({ project: project.id, to: today.toISOString() })) {
    const at = Date.parse(run.ended ?? run.started);
    if (at >= +yesterday && at < +today) tokens.set(run.task, (tokens.get(run.task) ?? 0) + run.tokens.input - run.tokens.cached + run.tokens.output);
  }
  const needs: { age: number; text: string }[] = [], motion: string[] = [], usage: string[] = [];
  const tasks = (await store.listTasks(project.id)).sort((a, b) => a.id.localeCompare(b.id));
  const recentLowRisk = lowRiskDigest(tasks, now).yesterday;
  const origin = recentLowRisk.length ? httpsOrigin((await store.readSettings()).board_address) : '';
  const lowRisk = recentLowRisk.map(item => {
    const undo = origin ? `Undo: ${origin}/t/${encodeURIComponent(item.id)}` : 'Undo it on its task page in Foreman';
    const change = telegramLine(item.change, 100);
    return `${item.id} ${change}${/[.!?…]$/.test(change) ? '' : '.'} ${item.why} ${item.undone ? 'Undone by ' + item.undone + '.' : undo}`;
  });
  let landed = 0;
  for (const task of tasks) {
    const { history, events } = await stages.history(task);
    const completion = events.findLast(event => event.data.to === 'done' || event.type === 'done');
    if (task.state === 'done' && (completion?.data.action === 'landed' || task.landed_commit) && recent(completion?.t ?? task.updated)) landed++;
    const current = history.current.stage, title = telegramLine(task.title, 70);
    if (task.needs_you || task.state === 'stuck') {
      const entered = events.findLast(event => (event.data.to ?? event.type) === task.state && event.data.from !== task.state);
      const age = +now - (entered ? Date.parse(entered.t) : Date.parse(task.updated));
      if (!isSnoozed(task, +now)) needs.push({ age, text: `${task.id} ${title}\n${telegramState(task, current)}, waiting ${telegramMinutes(age)}` });
    } else if (!task.backlog && (['planning', 'queued', 'setup', 'running', 'checking', 'landing'].includes(task.state)
      || task.state === 'inbox' && task.after?.length
      || task.state === 'done' && releases.some(({ state }) => state?.running && state.tasks?.includes(task.id)))) {
      const { staged } = await stages.detail(task, +now);
      const stage = staged.stages.find(stage => stage.name === current)!;
      const check = stage.checks?.find(check => check.status === 'running');
      const left = check && 'remaining_ms' in check && typeof check.remaining_ms === 'number' ? check.remaining_ms
        : (stage.expected_ms ?? 0) - stage.working_ms;
      const estimate = stage.waiting_reason ? telegramLine(stage.waiting_reason, 80)
        : left > 0 ? `about ${telegramMinutes(Math.max(60000, left))} left` : 'No time estimate yet';
      motion.push(`${task.id} ${title}\n${stage.name}, ${estimate}`);
    }
    const working = await stages.workingTime(task, +yesterday, +today);
    if (tokens.has(task.id) || working) usage.push(`${task.id}, ${(tokens.get(task.id) ?? 0).toLocaleString('en-US')} new tokens, ${telegramMinutes(working)} working`);
  }
  if (!needs.length && !landed && !builds.length && !lowRisk.length && !motion.length && !usage.length) return '';
  const heading = `${telegramLine(project.name, 80)}\n${needs.length === 1 ? '1 thing needs you' : `${needs.length} things need you`}`;
  const groups: [string, string[]][] = [
    ['Needs you', needs.sort((a, b) => b.age - a.age).map(item => item.text)],
    [`Landed since yesterday (${landed})`, builds],
    ['In motion', motion],
    ["Yesterday's tokens and working time", usage],
  ];
  if (lowRisk.length) groups.splice(2, 0, [`Landed without waiting for you (${lowRisk.length})`, lowRisk]);
  const text = [heading, ...groups.map(([label, lines]) => [label, ...lines].join('\n'))].join('\n\n');
  if (text.length <= 4000) return text;
  // Give each section room when a busy project exceeds Telegram's single-message limit.
  return [heading, ...groups.map(([label, lines]) => {
    let section = label, count = 0;
    for (const line of lines) {
      if (section.length + line.length > Math.min(920, Math.floor((3800 - heading.length) / groups.length))) break;
      section += '\n' + line;
      count++;
    }
    return count === lines.length ? section : `${section}\nAnd ${lines.length - count} more. Open Foreman to see them.`;
  })].join('\n\n');
}
interface Digest { projects: Record<string, { day: string; at: string }> }
const localDay = (now: Date) => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

export class MorningSummary {
  store: ForemanStore; telegram: Telegram;
  #timer?: ReturnType<typeof setInterval>;
  beforeSend?: () => Promise<unknown>;
  board?: { update(lines: ReturnType<typeof providerLines>): void };
  #stages: TaskStages;
  #alerts: Alerts;
  constructor(store: ForemanStore, telegram: Telegram, beforeSend?: () => Promise<unknown>, stages = new TaskStages(store, () => false), alerts = new Alerts(store, telegram)) {
    this.beforeSend = beforeSend; this.store = store; this.telegram = telegram; this.#stages = stages; this.#alerts = alerts;
  }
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
      for (const { item, phase, text } of dueNotices(items, sent, now, boardOrigin(await this.store.readSettings()))) {
        if (!(await projectConnections(this.store, item.project)).telegram.paired) continue;
        // Reserve before delivery, as for the daily digest.
        (sent[item.id] ??= {})[phase] = now.toISOString();
        await atomicWrite(path, JSON.stringify(sent));
        const name = telegramLine((await this.store.getProject(item.project)).name, 80);
        const body = text.split('\n').map(line => telegramLine(line, 240)).join('\n');
        try { await this.telegram.sendProjectMessage(item.project, `${name}\nNeeds you\n${body}`, { projectHeader: true }); }
        catch { this.store.changes.emit('warning', 'Telegram could not deliver the waiting notice for ' + item.id); }
      }
    });
  }
  async notifyProviders() {
    const lines = providerLines(await providerState(this.store, await this.store.readSettings()));
    this.board?.update(lines);
    for (const agent of agents) {
      const outage = lines.find(row => row.agent === agent);
      await this.#alerts.report('provider-' + agent, outage
        ? { firing: true, value: 'Unavailable', text: 'Agent unavailable: ' + outage.text }
        : { firing: false, value: 'Available' });
    }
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
        const text = await morningMessage(this.store, this.#stages, p, now);
        if (!manual) {
          // Reserve before the network call: a restart after Telegram accepts must not send twice.
          // An interrupted/failed delivery is not retried automatically; Send it now remains available.
          state.projects[p.id] = { day: localDay(now), at: now.toISOString() };
          await atomicWrite(path, JSON.stringify(state, null, 2) + '\n');
        }
        if (text) try { if (await this.telegram.sendProjectMessage(p.id, text, { projectHeader: true })) sent++; } catch { failed++; }
      }
      return { sent, ...(failed ? { failed } : {}) };
    });
  }
}
