import { ownerChecks } from '../core/owner-checks.ts';
import { collect, inBacklog, parseRequest, render, scope, visibleProjects, type Kind, type Live } from './telegram-lists.ts';
import { fallbackTitle, inferIntake } from '../worker/intake.ts';
import { getProposal, listProposals } from '../core/proposals.ts';
import type { Proposal } from '../core/proposals.ts';
import { randomInt, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ForemanError, atomicWrite, withLock, transitionStamp, transition } from '../core/index.ts';
import type { ForemanStore, Task, TaskEvent, Action, State, Change } from '../core/index.ts';
import { textFile } from '../core/files.ts';
import { boardOrigin, readSecrets, updateSecrets, projectConnections } from '../core/settings.ts';
import type { Secrets, TelegramBot, TelegramConnection } from '../core/settings.ts';
import type { Jira } from './jira.ts';
import { limitedBytes } from './http.ts';
import type { Transport } from './http.ts';
import { recentStopRecommendation } from '../server/rework.ts';
import { suggestedTasks } from '../server/suggested-tasks.ts';
import { stageHistory, taskStages } from '../server/task-stages.ts';
import type { ReleaseState } from '../worker/release.ts';

type Connection = TelegramConnection & TelegramBot & { project: string };
interface Draft {
  lane?: Task['lane'];
  feature?: string;
  text: string; backlog: boolean; research: boolean; title: string; questions: string[];
  source: number; links: string[]; photo?: any[]; document?: any; mediaReplies?: { message_id: number; photo?: any[]; document?: any }[];
}
function messageLinks(message: any): string[] {
  const text = message.text || message.caption || '';
  const links: string[] = [];
  for (const entity of message.entities ?? message.caption_entities ?? []) {
    if (entity.type !== 'url' && entity.type !== 'text_link') continue;
    let url = entity.type === 'text_link' ? entity.url : text.slice(entity.offset, entity.offset + entity.length);
    if (typeof url !== 'string') continue;
    if (/^[\w.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(url)) url = 'https://' + url;
    if (/^https?:\/\//.test(url) && url.length <= 2000) links.push(url);
  }
  return [...new Set(links)].slice(0, 20);
}
interface MessageRoute {
  id: string; bot?: string; chat: number; message: number; incoming?: boolean; thread?: number; project: string;
  answer?: { id: string; suggestion?: number };
  list?: { kind: Kind; filter: string; page: number }; items?: string[]; versions?: string[]; card?: boolean; target?: string;
  intake?: boolean; rename?: boolean; draft?: Draft; choices?: string[];
  stopChoice?: boolean; proposalMove?: boolean; stops?: string[]; groupStop?: boolean;
  confirmCancel?: boolean; proposal?: string; task?: string; chatMessage?: string; chatNoticeAt?: number; chatNoticeReason?: string; chatFollowedUp?: boolean; prefill?: string; state?: State; version?: string; note?: Action; parent?: string; ticket?: string; active: boolean;
}
interface Routing { messages: MessageRoute[]; notified: Record<string, string> }
const labels: Record<string, string> = { stop: 'Stop', 'to-backlog': 'To backlog', choose: 'Answered', 'choose-own': 'Answer in my own words', 'stop-here': 'Stop here, nothing more needed', 'follow-up': 'Ask a follow-up', finish: 'Done', answer: 'Answer questions', approve: 'Approve plan', 'approve-later': 'Approve to backlog', 'change-plan': 'Change the plan', accept: 'Accept', 'accept-anyway': 'Accept anyway', 'request-changes': 'Request changes', retry: 'Try again', 'retry-note': 'Try again with a note', 'more-budget': 'Give it more time', 'use-resolution': 'Approve this result and land', 'resolve-myself': "I'll resolve it myself", cancel: 'Cancel and clean up', import: 'Import', open: 'Open' };
const messageTextLimit = 4000;
const approvalActions = ['approve', 'approve-later'] as const;
const isApproval = (key: string): key is typeof approvalActions[number] => approvalActions.some(action => action === key);
const keptActions = ['more-budget', 'retry', 'to-backlog', ...approvalActions];
const pairingHint = "To connect this chat, send /pair and the six-digit code from the project's Telegram settings.";
const unavailable = 'That action is no longer available.';

export function html(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function plain(text: string): string {
  return text.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export const telegramMinutes = (ms: number) => Math.max(0, Math.round(ms / 60000)) + ' min';
function telegramText(text: string) {
  return text.replace(/\p{RGI_Emoji}/gv, '').replace(/\s*·\s*/g, ', ');
}
export function telegramLine(text: string, limit = 160) {
  const clean = telegramText(text).replace(/\s+/g, ' ').trim();
  return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '…' : clean;
}

function preview(text: string) {
  const line = text.split('\n').find(line => line.trim() && !/^\s*(?:#|\||```)/.test(line));
  return telegramLine((line ?? '').replace(/^\s*(?:[-*]|\d+\.)\s+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, ''));
}

function plainLines(md: string) {
  return md.split(/\r?\n/).flatMap(line => {
    const clean = line.replace(/^\s*#{1,6}\s+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '');
    if (!clean.trimStart().startsWith('|')) return [clean];
    const cells = clean.split('|').map(cell => cell.trim()).filter(Boolean);
    return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [cells.join(', ')];
  }).join('\n').trim();
}

function cutAtSentence(text: string, max: number) {
  if (!text || html(text).length <= max) return text;
  const more = 'More on the board.';
  let end = 0;
  for (const sentence of text.matchAll(/[.!?…](?=\s|$)/g)) {
    if (html(text.slice(0, sentence.index + 1)).length + more.length + 1 > max) break;
    end = sentence.index + 1;
  }
  return end ? `${text.slice(0, end)} ${more}` : more;
}

function fitNotice(before: string[], after: string[], summary = '', label = '') {
  const room = messageTextLimit - html([...before, ...after].join('\n') + label).length - 200;
  const lines = [...before, summary && label + cutAtSentence(summary, Math.min(600, room)), ...after].filter(Boolean).join('\n').split('\n');
  const messages: string[] = [];
  let message = '';
  for (let line of lines) {
    if (message && html(`${message}\n${line}`).length > messageTextLimit) {
      messages.push(message);
      message = '';
    }
    while (html(line).length > messageTextLimit) {
      let length = 0, end = 0;
      for (const character of line) {
        length += html(character).length;
        if (length > messageTextLimit) break;
        end += character.length;
      }
      const prefix = line.slice(0, end);
      const cut = (prefix.match(/^.*[.!?…]\s/) ?? prefix.match(/^.*\s/))?.[0].length ?? end;
      messages.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    message += (message ? '\n' : '') + line;
  }
  if (message) messages.push(message);
  return messages;
}

export function telegramState(task: Task, stage: string) {
  const words: Partial<Record<State, string>> = {
    ready: task.kind === 'research' ? 'Report ready' : task.kind === 'batch' ? 'Batch plan ready' : 'Ready for you',
    stuck: 'Stuck in ' + stage, decision: 'Needs your decision', questions: 'Has questions for you',
    'plan-ready': 'Plan ready for you', done: task.landed_commit ? 'Landed' : 'Done', cancelled: 'Cancelled',
  };
  return words[task.state] ?? stage;
}

const taskSubject = (id: string, project: string, limit = 80) => `${id} (${telegramLine(project, limit)})`;
const boardLinkLabel = 'Open the board';
const openLine = (url: string) => `${url.startsWith('https://') ? boardLinkLabel : 'Open on your Mac'}: ${url}`;
const openButton = (id: string, url: string) => url.startsWith('https://')
  ? { text: boardLinkLabel, url } : { text: 'Open', callback_data: `f:${id}:open` };

function taskNotice(task: Task, project: string, staged: ReturnType<typeof taskStages>, url: string, recommended?: string) {
  const state = task.state === 'done' ? 'Landed' : telegramState(task, staged.current_stage);
  const header = `${taskSubject(task.id, project, Infinity)}\n${state}\n${telegramLine(task.title, Infinity)}`;
  const open = openLine(url);
  if (task.state === 'done') return fitNotice([header], [open]);
  if (task.state === 'ready') {
    const { working_ms, waiting_ms } = staged.stage_time;
    const summary = plainLines(task.result.split(/^[ \t]*(?:How to check it:|Branch:)/m, 1)[0]);
    return fitNotice([header], [ownerChecks({ check_steps: task.check_steps?.map(plainLines), watch_for: task.watch_for?.map(plainLines) }),
      `${telegramMinutes(working_ms)} working, ${telegramMinutes(waiting_ms)} waiting`, open], summary || 'Open Foreman to see the result.');
  }
  if (task.state === 'stuck' || task.state === 'decision') {
    const reason = plainLines(task.decision?.headline || task.needs_you_reason);
    const [first, rest] = reason.match(/^([\s\S]*?[.!?])\s+([\s\S]+)$/)?.slice(1) ?? [reason, ''];
    const sentence = (text: string) => text + (/[.!?…]$/.test(text) ? '' : '.');
    const why = first ? sentence(first) : 'Foreman paused this task.';
    const detail = preview(task.decision?.report ?? '').split(/(?<=[.!?])\s+/, 1)[0];
    const next = rest ? sentence(rest) : detail && sentence(detail) !== sentence(first) ? sentence(detail)
      : task.decision?.gate ? 'Open the task to see the findings and move work to a follow-up.'
      : task.gates?.some(gate => gate.status === 'failed') ? 'Open the task to see what failed.' : 'Foreman is waiting for you to choose how to continue.';
    const choices = task.state === 'decision' ? (task.decision?.choices ?? []).map(({ label, effect }) => plainLines(`${label}: ${effect}`).replace(/\s*\n\s*/g, ' ')) : [];
    return fitNotice([header, why, next, recommended ? 'Recommended: ' + telegramLine(recommended) : 'No recommendation yet.', ...choices], [open]);
  }
  if (task.state === 'questions') return fitNotice([header, ...(task.questions ?? []).slice(0, 4).map((question, i) => `${i + 1}. ${telegramLine(question, 120)}`), 'Open the task in Foreman to answer them.'], [open]);

  const [intro, ...parts] = task.plan.split(/^##[ \t]+(.+)$/m);
  const sections: { name: string; body: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) sections.push({ name: parts[i].trim().toLowerCase(), body: parts[i + 1].trim() });
  const section = (name: string) => sections.findLast(part => part.name === name)?.body ?? '';
  const paragraphs = (md: string) => md.split(/\n[ \t\r]*\n/).map(plainLines).filter(Boolean);
  const outcome = paragraphs(sections.find(part => part.name === 'outcome')?.body ?? '')[0];
  const prose = (text: string) => !/^\s*(?:[-*]|\d+\.)\s/.test(text) && (text.length >= 40 || /[.!?…]$/.test(text));
  const context = sections.filter(part => ['context', 'outcome'].includes(part.name)).flatMap(part => paragraphs(part.body))
    .find(text => prose(text) && text !== 'A report with choices for you (no code changes)' && text !== 'A research report saved in project notes');
  const other = sections.filter(part => !/^(before you approve|needs approval|outcome|steps|testing notes|left out|files expected to change|done when)$/.test(part.name));
  const summary = plainLines(section('summary')) || context || [intro, ...other.map(part => part.body)].flatMap(paragraphs).find(prose)
    || plainLines(intro).split('\n', 1)[0].replace(/^\s*(?:[-*]|\d+\.)\s+/, '');
  const findings = plainLines(task.plan_findings?.length ? task.plan_findings.map(finding => `- ${finding.problem} — Suggested fix: ${finding.suggestion}`).join('\n') : section('before you approve'));
  const approval = plainLines(section('needs approval')), done = plainLines(section('done when'));
  return fitNotice([header, findings && `Before you approve:\n${findings}`], [approval && `Needs approval:\n${approval}`,
    `Plan: ${outcome || 'Open Foreman to review the plan.'}`, `Files expected to change: ${task.files?.length ?? 0}`, done && `Done when: ${done}`, open], summary, 'What it will do: ');
}

export const telegramBuild = (build: string) => build ? `Build ${telegramLine(build, 32)} is out` : 'A new build is out';

function actionLabel(task: Task, key: string): string {
  if (key === 'approve' && task.plan_stale) return 'Run as planned';
  if (key === 'change-plan' && task.plan_stale) return 'Update the plan';
  if (key === 'retry' && task.landing && task.needs_you_reason.startsWith('The push was rejected:')) return 'Push again';
  if (key === 'retry-note' && task.merge_review) return 'Ask for a different merge';
  if (key === 'cancel' && task.state === 'plan-ready') return 'Cancel this task';
  if (key === 'cancel' && task.kind === 'batch') return 'Cancel batch';
  if (key === 'cancel' && task.feature_work?.action === 'try') return 'Close feature Try it';
  if (key === 'accept' && task.state === 'stuck') return task.result?.trim() ? 'Accept the earlier work' : 'Accept as done';
  if (key === 'stop-here' && !task.kind && (task.outcome ?? 'code') === 'code' && (task.branch || task.worktree)) return 'Stop here and get the code ready to land';
  return labels[key] ?? task.decision?.choices[Number(key.slice(7))]?.label ?? key;
}

function backlogMove(task: Task) {
  if (task.backlog || task.kind === 'batch' || task.trying?.running) return;
  if (['planning', 'running'].includes(task.state)) return 'stop';
  if (['inbox', 'questions', 'plan-ready', 'queued'].includes(task.state)) return 'to-backlog';
}

export function telegramActions(task: Task): string[] {
  return [...taskActions(task), ...(backlogMove(task) === 'to-backlog' ? ['to-backlog'] : [])];
}
function queues(task: Task, action: Action, note?: string) {
  const result = transition(task, action, note);
  return result.ok && result.task.state === 'queued';
}
const choiceNote = (choice: { label: string; effect: string }) => choice.label + ' — ' + choice.effect;

function taskActions(task: Task): string[] {
  if (task.state === 'plan-ready' && !task.merge_review && !task.landing && !task.check_merge) {
    return approvalActions.filter(action => queues(task, action));
  }
  if (task.state === 'decision' && task.decision && !task.decision.gate) {
    return task.decision.choices.flatMap((choice, i) =>
      (choice.action === 'code' || choice.action === 'report') && queues(task, 'choose', choiceNote(choice)) ? ['choose-' + i] : []);
  }
  if (task.state === 'stuck' && !task.landing && !task.merge_review && !task.check_merge) {
    const budget = /budget|time|token/i.test(task.needs_you_reason) && !task.needs_you_reason.startsWith('The push was rejected:');
    return [...(budget && queues(task, 'more-budget') ? ['more-budget'] : []), ...(queues(task, 'retry') ? ['retry'] : [])];
  }
  return [];
}
/** The commands Telegram shows when the owner types "/" (registered with each bot when its polling starts). */
const COMMANDS = [
  { command: 'status', description: 'What is running and what is waiting for you' },
  { command: 'task', description: 'See a task and what it is waiting for: /task task-number' },
  { command: 'new', description: 'Save a task to the backlog: /new description' },
  { command: 'help', description: 'Show this list' },
];
export class Telegram {
  store: ForemanStore;
  #jira: Jira;
  #fetch: Transport;
  #running = false;
  #pollers = new Map<string, { controller: AbortController; loop: Promise<void> }>();
  #chatTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #pending: Promise<void> = Promise.resolve();
  #infer: typeof inferIntake;
  #live?: () => Live | undefined;
  constructor(store: ForemanStore, jira: Jira, options: { live?: () => Live | undefined; fetch?: Transport; intake?: typeof inferIntake } = {}) { this.#live = options.live; this.#infer = options.intake ?? inferIntake; this.store = store; this.#jira = jira; this.#fetch = options.fetch ?? globalThis.fetch; }
  async #call(token: string, method: string, body: any = {}, signal?: AbortSignal): Promise<any> {
    const formatted = ['sendMessage', 'editMessageText'].includes(method) && body.parse_mode === 'HTML';
    const fallback = () => { const { parse_mode, ...rest } = body; return this.#call(token, method, { ...rest, text: plain(body.text).slice(0, messageTextLimit) }, signal); };
    if (formatted && body.text.length > messageTextLimit) return fallback();
    try {
      const response = await this.#fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(12000) });
      const result = await response.json().catch(() => null) as any;
      if (response.ok && result?.ok) return result.result;
      if (response.status === 400 || result?.error_code === 400) {
        if (method === 'editMessageText' && /message is not modified/i.test(result?.description)) return true;
        if (formatted) return fallback();
      }
      throw new Error();
    } catch { throw new ForemanError('Telegram could not complete the request.'); }
  }
  async #connection(project: string, secrets?: Secrets): Promise<Connection | undefined> {
    secrets ??= await readSecrets(this.store);
    const connection = secrets.projects?.[project]?.telegram, bot = connection && secrets.bots?.[connection.bot];
    return connection && bot ? { ...bot, ...connection, project } : undefined;
  }
  async #routing(): Promise<Routing> {
    const state: Routing = JSON.parse(await textFile(await this.store.path('telegram-state.json'), '{"messages":[],"notified":{}}'));
    const secrets = await readSecrets(this.store);
    // Routes written before project connections used one bot. Preserve their buttons after migration.
    for (const ref of state.messages) ref.bot ??= secrets.projects?.[ref.project]?.telegram?.bot;
    return state;
  }
  async #updateRouting(update: (state: Routing) => void) {
    const path = await this.store.path('telegram-state.json');
    return withLock(path, async () => {
      const state = await this.#routing(); update(state); state.messages = state.messages.slice(-2000);
      const secrets = await readSecrets(this.store);
      for (const ref of state.messages) ref.bot ??= secrets.projects?.[ref.project]?.telegram?.bot;
      await atomicWrite(path, JSON.stringify(state, null, 2) + '\n'); return state;
    });
  }
  async #clearProjectRoutes(project: string) {
    const tasks = new Set((await this.store.listTasks(project)).map(t => t.id));
    await this.#updateRouting(state => {
      for (const ref of state.messages) if (ref.project === project && ref.proposal) delete state.notified['proposal:' + ref.proposal];
      state.messages = state.messages.filter(ref => ref.project !== project);
      for (const id of tasks) delete state.notified[id];
    });
  }
  /** Serialize reconciliation so connecting the same token never starts a second long poll. */
  async #restartPolling() {
    await withLock(this.store.root + '/telegram-pollers', async () => {
      const bots = (await readSecrets(this.store)).bots ?? {};
      const desired = new Map(this.#running ? Object.entries(bots).map(([id, bot]) => [bot.token, id]) : []);
      for (const [token, poller] of this.#pollers) if (!desired.has(token)) {
        poller.controller.abort(); await poller.loop; this.#pollers.delete(token);
      }
      for (const [token, id] of desired) if (!this.#pollers.has(token)) {
        const controller = new AbortController();
        this.#pollers.set(token, { controller, loop: this.#poll(id, token, controller.signal) });
      }
    });
  }
  #removeUnusedBots(secrets: Secrets) {
    const used = new Set(Object.values(secrets.projects ?? {}).map(p => p.telegram?.bot));
    for (const id of Object.keys(secrets.bots ?? {})) if (!used.has(id)) delete secrets.bots![id];
  }
  async connect(project: string, input: any) {
    await this.store.getProject(project);
    if (input?.same_as !== undefined && typeof input.same_as !== 'string') throw new ForemanError('Choose a project to use its bot.');
    let verified: any;
    if (input?.same_as === undefined) {
      if (typeof input?.token !== 'string' || !input.token.trim() || /\s|\//.test(input.token)) throw new ForemanError("Telegram didn't accept that: check the bot token.");
      try { verified = await this.#call(input.token, 'getMe'); if (!verified?.username) throw new Error(); }
      catch { throw new ForemanError("Telegram didn't accept that: check the bot token."); }
    } else await this.store.getProject(input.same_as);
    await withLock(this.store.root + '/telegram-connections', async () => {
      const secrets = await readSecrets(this.store);
      let botId = input.same_as !== undefined ? secrets.projects?.[input.same_as]?.telegram?.bot : Object.keys(secrets.bots ?? {}).find(id => secrets.bots![id].token === input.token);
      if (input.same_as !== undefined && (!botId || !secrets.bots?.[botId])) throw new ForemanError('That project has no Telegram bot.', 409);
      let bot: TelegramBot | undefined;
      if (!botId) {
        botId = randomUUID(); let offset = 0;
        // Only new tokens are drained. A shared bot already has a poller and saved offset.
        try { const old = await this.#call(input.token, 'getUpdates', { offset: -1, timeout: 0 }); offset = old.length ? old.at(-1).update_id + 1 : 0; } catch { /* getMe already verified the token. */ }
        bot = { token: input.token, bot_username: verified.username, offset };
      }
      const codes = new Set(Object.values(secrets.projects ?? {}).map(p => p.telegram?.pairing_code));
      let pairing_code: string; do { pairing_code = String(randomInt(100000, 1000000)); } while (codes.has(pairing_code));
      await updateSecrets(this.store, saved => {
        if (bot) (saved.bots ??= {})[botId!] = bot;
        ((saved.projects ??= {})[project] ??= {}).telegram = { bot: botId!, pairing_code };
        this.#removeUnusedBots(saved);
      });
      await this.#clearProjectRoutes(project);
      await this.#restartPolling();
    });
    return (await projectConnections(this.store, project)).telegram;
  }
  async disconnect(project: string) {
    await this.store.getProject(project);
    await withLock(this.store.root + '/telegram-connections', async () => {
      await updateSecrets(this.store, secrets => {
        if (secrets.projects?.[project]) delete secrets.projects[project].telegram;
        this.#removeUnusedBots(secrets);
      });
      await this.#clearProjectRoutes(project); await this.#restartPolling();
    });
    return { configured: false, paired: false };
  }
  start() {
    if (this.#running) return;
    this.#running = true; this.store.changes.on('transition', this.#changed); this.store.changes.on('change', this.#chatChanged); this.store.changes.on('proposal', this.#proposalChanged); this.store.changes.on('release', this.#releaseChanged);
    this.#enqueue(() => this.#restartPolling());
    this.#enqueue(async () => { for (const task of await this.store.listTasks()) if (task.needs_you) await this.#notify(task); for (const project of await this.store.listProjects()) for (const proposal of await listProposals(this.store, project.id)) if (proposal.status === 'open') await this.#notifyProposal(proposal); });
  }
  async stop() {
    this.#running = false; this.store.changes.off('transition', this.#changed); this.store.changes.off('change', this.#chatChanged); this.store.changes.off('proposal', this.#proposalChanged); this.store.changes.off('release', this.#releaseChanged);
    for (const timer of this.#chatTimers.values()) clearTimeout(timer);
    this.#chatTimers.clear();
    await this.#restartPolling(); await this.#pending;
  }
  idle() { return this.#pending; }
  #enqueue(work: () => Promise<void>, task?: Task) {
    this.#pending = this.#pending.then(work).catch(async () => {
      if (task) await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'telegram-error', text: "Couldn't update Telegram: the bot connection was unavailable.", data: {} }).catch(() => {});
    });
  }
  #changed = (task: Task, event: TaskEvent) => {
    this.#enqueue(async () => {
      if (event.data.from === event.data.to && !task.needs_you) return;
      const connection = await this.#connection(task.project);
      if (!connection?.owner_id || !connection.chat_id) return;
      const events = await this.store.readEvents(task.id);
      const index = events.findLastIndex(saved => saved.t === event.t && saved.type === event.type && saved.data.to === event.data.to);
      const previousVersion = transitionStamp(events.slice(0, index));
      const previous = (await this.#routing()).messages.filter(ref => ref.bot === connection.bot && ref.task === task.id && ref.active && !ref.card && !ref.stopChoice && !ref.incoming && !ref.answer && ref.state === event.data.from && ref.version === previousVersion);
      const action = String(event.data.action ?? '');
      for (const ref of previous) if (!ref.note && !ref.confirmCancel && !ref.intake && !ref.prefill) {
        try { await this.#editChoice(connection, ref, task.title, labels[action] ?? event.text); }
        catch { /* Deleted/old messages must not suppress the next needs-you notification. */ }
      }
      if (previous.length) await this.#updateRouting(state => { for (const ref of state.messages) if (previous.some(old => old.id === ref.id)) ref.active = false; });
      if (task.needs_you || event.data.action === 'landed') await this.#notify(task, `${event.t}:${index}`);
    }, task);
  };
  #releaseChanged = (project: string, state: ReleaseState) => this.#enqueue(async () => {
    if (state.running || !state.ok) return;
    const name = telegramLine((await this.store.getProject(project)).name, 80);
    const tasks = state.carried ?? [];
    const ids = `${tasks.slice(0, 3).join(', ')}${tasks.length > 3 ? ` and ${tasks.length - 3} more` : ''}`;
    await this.sendProjectMessage(project, [ids ? taskSubject(ids, name) : name, telegramBuild(state.build),
      state.feature && `Feature: ${telegramLine(state.feature, 80)}`,
    ].filter(Boolean).join('\n'), { projectHeader: true });
  });
  #proposalChanged = (proposal: Proposal) => this.#enqueue(async () => {
    if (proposal.status === 'open') return this.#notifyProposal(proposal);
    const connection = await this.#connection(proposal.project);
    if (!connection?.owner_id || !connection.chat_id) return;
    const refs = (await this.#routing()).messages.filter(r => r.bot === connection.bot && r.proposal === proposal.id && r.active);
    for (const ref of refs) {
      await this.#editChoice(connection, ref, proposal.title, proposal.status === 'rejected' ? 'Rejected' : 'Approved');
      await this.#updateRouting(state => { const current = state.messages.find(r => r.id === ref.id); if (current) current.active = false; });
    }
  });
  async #notifyProposal(proposal: Proposal) {
    const connection = await this.#connection(proposal.project);
    if (!connection?.owner_id || !connection.chat_id || (await getProposal(this.store, proposal.id)).status !== 'open') return;
    if ((await this.#routing()).notified['proposal:' + proposal.id]) return;
    const project = await this.store.getProject(proposal.project), thread = await this.#topic(connection, project.id), id = randomBytes(5).toString('hex');
    const text = `${telegramLine(project.name, 80)}\nNeeds your decision\n${telegramLine(proposal.title)}\n${telegramLine(proposal.why)}\n${telegramLine(proposal.path)}\nBefore: ${telegramLine(proposal.before ?? '(new file)', 250)}\nAfter: ${telegramLine(proposal.after ?? '(remove or promote)', 250)}`;
    const url = await this.#portalURL(`/p/${encodeURIComponent(project.id)}/context`);
    const result = await this.#send(connection, html(text), thread, { reply_markup: { inline_keyboard: [[openButton(id, url)]] } }, '');
    await this.#updateRouting(state => { state.notified['proposal:' + proposal.id] = 'open'; state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread, project: proposal.project, proposal: proposal.id, active: true }); });
  }
  #chatChanged = (change: Change) => {
    if (!change.chat) return;
    const { scope, id, message } = change.chat;
    this.#enqueue(async () => {
      const { messages } = await this.#routing();
      if (message.role === 'agent' && messages.some(ref => ref.answer?.id === message.id)) return;
      const ref = messages.findLast(ref => ref.chatMessage === (message.reply_to ?? message.id));
      if (!ref) return;
      const connection = await this.#connection(ref.project);
      if (!connection?.owner_id || connection.chat_id !== ref.chat || connection.bot !== ref.bot || ref.target && !(await this.#visible(connection)).some(p => p.id === ref.target)) return;
      if (message.role === 'you') {
        const terminal = message.state === 'answered' || message.state === 'failed';
        if (terminal) {
          clearTimeout(this.#chatTimers.get(message.id));
          this.#chatTimers.delete(message.id);
          if (scope === 'task' && !ref.chatNoticeAt && message.state === 'answered' && !message.run) {
            await this.#send(connection, 'Received. Added to the task notes.', ref.thread, { reply_parameters: { message_id: ref.message } }, '');
          }
          return;
        }
        const interval = 5 * 60_000;
        let sentAt = ref.chatNoticeAt;
        let followedUp = ref.chatFollowedUp;
        const reasonFor = (waiting?: string) => waiting ?? (this.#live?.()?.closed === false ? 'Foreman has your message.' : 'Waiting for the worker to start.');
        let reasonChanged = reasonFor(message.waiting_reason) !== ref.chatNoticeReason;
        if (!sentAt || Date.now() - sentAt >= interval) {
          const latest = sentAt ? (await this.store.readChat(scope, id)).find(item => item.id === message.id) : message;
          if (!latest || !['sent', 'waiting'].includes(latest.state)) return;
          const reason = reasonFor(latest.waiting_reason);
          if (followedUp && reason === ref.chatNoticeReason) return;
          const line = sentAt && reason === 'Answering now.' ? 'Still working on your reply.' : reason;
          await this.#send(connection, html((sentAt ? '' : 'Received. ') + telegramLine(line)), ref.thread, { reply_parameters: { message_id: ref.message } }, '');
          followedUp = Boolean(sentAt);
          reasonChanged = false;
          sentAt = Date.now();
          await this.#updateRouting(state => {
            const route = state.messages.find(route => route.id === ref.id);
            if (route) Object.assign(route, { chatNoticeAt: sentAt, chatNoticeReason: reason, chatFollowedUp: followedUp });
          });
        }
        if (this.#running && (!followedUp || reasonChanged) && !this.#chatTimers.has(message.id)) {
          const timer = setTimeout(() => {
            this.#chatTimers.delete(message.id);
            this.#enqueue(async () => {
              const latest = (await this.store.readChat(scope, id)).find(item => item.id === message.id);
              if (latest && (latest.state === 'waiting' || latest.state === 'sent')) this.#chatChanged({ path: '', chat: { scope, id, message: latest } });
            });
          }, Math.max(1, sentAt + interval - Date.now()));
          timer.unref();
          this.#chatTimers.set(message.id, timer);
        }
        return;
      }
      const task = scope === 'task' ? await this.store.getTask(id) : undefined;
      const routeId = randomBytes(5).toString('hex');
      const suggestion = message.suggestions?.findIndex(item => (item.type === 'task' || item.type === 'research') && !item.done) ?? -1;
      const name = (await this.store.getProject(task?.project ?? id)).name;
      const subject = task ? taskSubject(task.id, name) : telegramLine(name, 80);
      const lines = message.text.split('\n').flatMap(line => {
        if (!line.trim().startsWith('|')) return [telegramText(line)];
        const cells = line.split('|').map(cell => cell.trim()).filter(Boolean);
        return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [telegramText(cells.join(', '))];
      });
      const result = await this.#send(connection, html([subject, ...lines].join('\n')), ref.thread, {
        reply_parameters: { message_id: ref.message },
        ...(suggestion >= 0 ? { reply_markup: { inline_keyboard: [[{ text: 'Save to backlog', callback_data: `f:${routeId}:save-backlog` }]] } } : {}),
      }, '');
      if (message.role === 'agent') {
        const version = task ? transitionStamp(await this.store.readEvents(id)) : undefined;
        const answer = { id: message.id, ...(suggestion >= 0 ? { suggestion } : {}) };
        await this.#updateRouting(state => state.messages.push({ ...ref, id: routeId, message: result.message_id, incoming: false, chatMessage: undefined, task: task?.id, state: task?.state, version, active: true, prefill: undefined, answer }));
      }
    });
  };
  async #editChoice(connection: Connection, ref: MessageRoute, title: string, choice: string) {
    const project = (await this.store.getProject(ref.target ?? ref.project)).name;
    const subject = ref.task ? taskSubject(ref.task, project) : telegramLine(project, 80);
    const body = html(`${subject}\nChosen: ${telegramLine(choice)}\n${telegramLine(title, 100)}`);
    const url = await this.#routeURL(ref);
    await this.#call(connection.token, 'editMessageText', { parse_mode: 'HTML', chat_id: ref.chat, message_id: ref.message, text: body, reply_markup: { inline_keyboard: [[openButton(ref.id, url)]] } });
  }
  async #topic(connection: Connection, project: string): Promise<number | undefined> {
    if (!connection.is_forum) return undefined;
    return withLock(this.store.root + '/telegram-topic/' + project, async () => {
      const latest = await this.#connection(project);
      if (!latest || latest.bot !== connection.bot || latest.chat_id !== connection.chat_id) throw new Error('Connection changed.');
      if (latest.thread) return latest.thread;
      const result = await this.#call(connection.token, 'createForumTopic', { chat_id: connection.chat_id, name: (await this.store.getProject(project)).name.slice(0, 128) });
      await updateSecrets(this.store, secrets => {
        const current = secrets.projects?.[project]?.telegram;
        if (current?.bot === connection.bot && current.chat_id === connection.chat_id) current.thread = result.message_thread_id;
      });
      return result.message_thread_id;
    });
  }
  async #messageText(connection: Connection, text: string) {
    if (!connection.is_forum) {
      const peers = Object.values((await readSecrets(this.store)).projects ?? {}).filter(p => p.telegram?.bot === connection.bot && p.telegram.chat_id === connection.chat_id);
      const name = '<b>' + html((await this.store.getProject(connection.project)).name) + '</b>';
      if (peers.length > 1 && !text.startsWith(name + '\n')) text = name + '\n' + text;
    }
    return text;
  }
  async #send(connection: Connection, text: string, thread?: number, extra: any = {}, prefix?: string) {
    const message = prefix === undefined ? await this.#messageText(connection, text) : prefix + text;
    return this.#call(connection.token, 'sendMessage', { parse_mode: 'HTML', chat_id: connection.chat_id, ...(thread ? { message_thread_id: thread } : {}), text: message, ...extra });
  }
  async sendProjectMessage(project: string, text: string, options: { html?: boolean; projectHeader?: boolean } = {}): Promise<boolean> {
    const connection = await this.#connection(project);
    if (!connection?.owner_id || !connection.chat_id) return false;
    await this.#send(connection, options.html ? text : html(text), await this.#topic(connection, project), {}, options.projectHeader ? '' : undefined);
    return true;
  }
  async sendForemanNotice(project: string, text: string): Promise<boolean> {
    const connection = await this.#connection(project);
    if (!connection?.owner_id || !connection.chat_id) return false;
    await this.#send(connection, html(text), undefined, {}, '<b>Foreman</b>\n');
    return true;
  }
  async #notify(task: Task, expectedVersion?: string) {
    const connection = await this.#connection(task.project);
    if (!connection?.owner_id || !connection.chat_id) return;
    // Read the notice content and its transition stamp under the same lock as approval.
    const [current, events] = await withLock(join(this.store.root, task.id), async () =>
      [await this.store.getTask(task.id), await this.store.readEvents(task.id)] as const);
    if (current.state !== task.state) return;
    const version = transitionStamp(events);
    if (expectedVersion && version !== expectedVersion) return;
    task = current;
    if ((await this.#routing()).notified[task.id] === version) return;
    const project = await this.store.getProject(task.project), thread = await this.#topic(connection, project.id);
    const id = randomBytes(5).toString('hex');
    const [runs, recommendation] = await Promise.all([
      task.state === 'ready' ? this.store.readRuns(task.id) : [],
      ['decision', 'stuck'].includes(task.state) ? recentStopRecommendation(this.store, task, events) : undefined,
    ]);
    const staged = taskStages(task, project, stageHistory(task, events, runs));
    const recommended = recommendation?.key;
    const keys = [...telegramActions(task), 'open'];
    const first = recommended ? keys.includes(recommended) ? recommended : 'open' : keys[0];
    const url = await this.#taskURL(task.id), open = openButton(id, url);
    const recommendationText = recommended ? `${actionLabel(task, recommended)}${first === 'open' ? `. Tap ${open.text} to use this choice.` : ''}` : undefined;
    const [notice, ...replies] = taskNotice(task, project.name, staged, url, recommendationText);
    const keyboard = [first, ...keys.filter(key => key !== first)].map(key => [key === 'open' ? open : { text: telegramLine(actionLabel(task, key), 64), callback_data: `f:${id}:${key}` }]);
    const result = await this.#send(connection, html(notice), thread, { reply_markup: { inline_keyboard: keyboard } }, '');
    await this.#updateRouting(state => { state.notified[task.id] = version; state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread, project: task.project, task: task.id, state: task.state, version, active: keys.length > 0 }); });
    // The first message and its buttons already work; a failed follow-up must not resend the notice.
    for (const reply of replies) await this.#send(connection, html(reply), thread, { reply_parameters: { message_id: result.message_id } }, '').catch(() =>
      this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'telegram-error', text: "Couldn't send the rest of the Telegram notice. Open the task on the board to see it all.", data: {} }).catch(() => {}));
  }
  async #poll(botId: string, token: string, signal: AbortSignal) {
    void this.#call(token, 'setMyCommands', { commands: COMMANDS }, signal).catch(() => {}); // fills Telegram's "/" menu; best effort
    let backoff = 1000;
    while (this.#running && !signal.aborted) {
      try {
        const bot = (await readSecrets(this.store)).bots?.[botId];
        if (!bot || bot.token !== token) break;
        const updates = await this.#call(token, 'getUpdates', { offset: bot.offset ?? 0, timeout: 30, allowed_updates: ['message', 'callback_query'] }, signal);
        if (signal.aborted) break;
        for (const update of updates) {
          if (signal.aborted) break;
          const latest = (await readSecrets(this.store)).bots?.[botId];
          if (!latest || latest.token !== token) break;
          if (update.update_id < (latest.offset ?? 0)) continue;
          try { await this.#processUpdate(botId, token, update); }
          catch { /* Ignore malformed updates and transient command failures; polling must stay alive. */ }
          await updateSecrets(this.store, secrets => { if (secrets.bots?.[botId]?.token === token) secrets.bots[botId].offset = update.update_id + 1; });
        }
        backoff = 1000;
        if (!updates.length) await delay(200, undefined, { signal, ref: false });
      } catch {
        if (signal.aborted) break;
        try { await delay(backoff, undefined, { signal, ref: false }); } catch { break; }
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }
  async #processUpdate(botId: string, token: string, update: any) {
    const message = update.message, callback = update.callback_query;
    const secrets = await readSecrets(this.store);
    const pair = (message?.text ?? '').match(/^\/pair(?:@\w+)?\s+(\d{6})\s*$/);
    if (pair) {
      const project = Object.keys(secrets.projects ?? {}).find(id => {
        const c = secrets.projects![id].telegram;
        return c?.bot === botId && !c.owner_id && c.pairing_code === pair[1];
      });
      if (!project || !message.from?.id || message.from.is_bot) return;
      const paired = await withLock(this.store.root + '/telegram-pair', async () => {
        let chat = message.chat;
        try { chat = { ...chat, ...await this.#call(token, 'getChat', { chat_id: chat.id }) }; } catch { /* Message metadata still routes private chats. */ }
        let claimed = false;
        await updateSecrets(this.store, saved => {
          const current = saved.projects?.[project]?.telegram;
          if (!current || current.bot !== botId || current.owner_id || current.pairing_code !== pair[1]) return;
          claimed = true; current.owner_id = message.from.id; current.chat_id = message.chat.id;
          current.chat_title = chat.title ?? chat.first_name ?? 'Private chat'; current.is_forum = Boolean(chat.is_forum); delete current.pairing_code;
        });
        return claimed ? this.#connection(project) : undefined;
      });
      if (paired) {
        await this.#send(paired, '<b>Paired.</b>');
        this.#enqueue(async () => {
          for (const task of await this.store.listTasks(project)) if (task.needs_you) await this.#notify(task);
          for (const proposal of await listProposals(this.store, project)) if (proposal.status === 'open') await this.#notifyProposal(proposal);
        });
      }
      return;
    }
    const sender = callback?.from ?? message?.from, chat = callback?.message?.chat ?? message?.chat;
    if (!sender || !chat || sender.is_bot) return;
    const incoming = callback?.message ?? message;
    const routes = (await this.#routing()).messages;
    const ref = routes.find(ref => ref.bot === botId && ref.chat === chat.id && (callback ? ref.message === incoming.message_id && callback.data?.startsWith('f:' + ref.id + ':') : ref.message === message.reply_to_message?.message_id)) ??
      (!callback && message?.reply_to_message ? routes.findLast(r => r.bot === botId && r.chat === chat.id && r.draft?.source === message.reply_to_message.message_id) : undefined);
    const body = message?.text || message?.caption || '';
    const request = parseRequest(body);
    const general = !incoming.message_thread_id || incoming.message_thread_id === 1;
    let candidates: Connection[] = [];
    for (const project of Object.keys(secrets.projects ?? {})) {
      const c = await this.#connection(project, secrets);
      if (!c || c.bot !== botId || c.owner_id !== sender.id || c.chat_id !== chat.id) continue;
      const topic = c.thread !== undefined && c.thread === incoming.message_thread_id;
      if (ref ? ref.project === project : !c.is_forum || topic || general) candidates.push(c);
    }
    if (!candidates.length) {
      if (message && /^\/start(?:@\w+)?(?:\s|$)/.test(body) &&
        Object.values(secrets.projects ?? {}).some(p => p.telegram?.bot === botId && !p.telegram.owner_id)) {
        await this.#call(token, 'sendMessage', { chat_id: chat.id, message_thread_id: message.message_thread_id, text: pairingHint });
      }
      return;
    }
    let connection = candidates[0];
    if (ref?.target && !(await this.#visible(connection)).some(p => p.id === ref.target)) return;
    if (callback) {
      try { await this.#callback(connection, callback); }
      catch (error) {
        const text = error instanceof ForemanError && error.message === unavailable ? unavailable : 'Could not complete that action. Try again shortly.';
        await this.#call(token, 'answerCallbackQuery', { callback_query_id: callback.id, text });
      }
      return;
    }
    if (!message) return;
    const thread = message.message_thread_id;
    if (ref?.draft && !ref.choices) {
      await this.#send(connection, 'Send /new with the whole description to save it to the backlog.', thread, {}, '');
      return;
    }
    if (ref?.note || ref?.rename || ref?.intake || ref?.draft) {
      await this.#onBoard(connection, message, ref);
      return;
    }
    if (request?.kind === 'card') {
      const matches = await this.#resolveTask(connection, thread, request.arg);
      if (matches.length !== 1) await this.#send(connection, matches.length ? 'Send the full task number: ' + matches.map(t => t.id).join(', ') : 'No matching task. Send a task number such as ibird-0042.', thread);
      else await this.#card(connection, thread, matches[0]);
      return;
    }
    if (request?.kind === 'status') {
      const visible = await this.#visible(connection);
      const projects = scope(visible, request.arg, connection.is_forum && thread && connection.thread === thread ? connection.project : undefined);
      const board = await collect(this.store, projects, this.#live?.(), visible);
      const text = projects.length ? render('status', board, projects, 0, line => line).text : 'No matching project. Send the command without a project name to see all your tasks.';
      await this.#send(connection, text, thread, { parse_mode: undefined }, '');
      return;
    }
    const text = body;
    const command = text.match(/^\/(new|help|start)(?:@\w+)?(?:\s([\s\S]*))?$/);
    if (text.startsWith('/') && !command) {
      await this.#send(connection, 'I don’t know ' + html(text.split(/\s/)[0]) + '. Send /help to see what I can do.', thread);
      return;
    }
    let args = command?.[2] ?? '';
    if (command?.[1] === 'new' && args.includes(':')) {
      const colon = args.indexOf(':');
      const selector = args.slice(0, colon).trim().toLowerCase();
      const projects = await this.store.listProjects();
      const selected = candidates.find(c => projects.some(p => p.id === c.project && (p.id === selector || p.name.toLowerCase() === selector)));
      if (selected) {
        connection = selected;
        candidates = [selected];
        args = args.slice(colon + 1).replace(/^[ \t]/, '');
      }
    }
    if (command && command[1] !== 'new') {
      await this.#command(connection, message, command[1]);
      return;
    }
    if (candidates.length > 1) {
      const names = await Promise.all(candidates.map(async c => (await this.store.getProject(c.project)).name));
      await this.#send(connection, `Which project do you mean? ${html(names.join(', '))}. Name it with /new project: text or /status project.`, thread);
      return;
    }
    if (command) {
      try { await this.#intake(connection, message, args); }
      catch (error) { await this.#send(connection, html(error instanceof ForemanError ? error.message : 'Could not create the task. Please try again.'), thread); }
      return;
    }
    if (!text || text.startsWith('/')) return;
    const reply = ref;
    if (reply?.task) {
      try {
        await this.store.sendChat('task', reply.task, text, [], 'telegram', sent =>
          this.#updateRouting(state => state.messages.push({ ...reply, id: randomBytes(5).toString('hex'), message: message.message_id, incoming: true, intake: undefined, note: undefined, answer: undefined, chatMessage: sent.id, chatNoticeAt: undefined, chatNoticeReason: undefined, chatFollowedUp: undefined, active: true })));
      } catch (error) { await this.#send(connection, `<b>${html(error instanceof ForemanError ? error.message : 'Could not send that message.')}</b>`, message.message_thread_id); }
    } else {
      const project = connection.project;
      if (project) {
        await this.store.sendChat('project', project, text, [], 'telegram', sent =>
          this.#updateRouting(state => state.messages.push({ id: randomBytes(5).toString('hex'), bot: connection.bot, chat: connection.chat_id!, message: message.message_id, thread: message.message_thread_id, project, chatMessage: sent.id, incoming: true, active: true })));
      }
    }
  }

  async #resolveTask(connection: Connection, thread: number | undefined, arg: string) {
    const projects = await this.#visible(connection);
    const tasks = (await this.store.listTasks()).filter(t => projects.some(p => p.id === t.project));
    const match = /^(?:([a-z0-9]+)-)?0*(\d{1,4})$/.exec(arg.replace(/ ([0-9]+)$/, '-$1'));
    const suffix = match && '-' + match[2].padStart(4, '0');
    let matches = match ? tasks.filter(t => match[1] ? t.id === match[1] + suffix : t.id.endsWith(suffix!)) : [];
    const local = matches.filter(t => t.project === connection.project);
    if (!match?.[1] && connection.is_forum && thread && thread === connection.thread && local.length) matches = local;
    return matches;
  }
  async #stopRequest(connection: Connection, thread: number | undefined, arg: string, stop: boolean, phrase: boolean) {
    const topic = connection.is_forum && thread && thread === connection.thread ? connection.project : undefined;
    const group = /^(?:all|everything)(?: on (.+))?$/.exec(arg);
    if (stop && (group || !arg)) {
      if (!group && !topic) {
        await this.#send(connection, 'Send /stop followed by a task number, or send /stop all.', thread);
        return true;
      }
      const projects = scope(await this.#visible(connection), group?.[1] || '', group ? undefined : topic);
      const all = await this.store.listTasks();
      let shown = false;
      for (const project of projects) {
        const tasks = all.filter(t => t.project === project.id && backlogMove(t) === 'stop');
        if (tasks.length) {
          await this.#stopList(connection, thread, project.name, tasks, !!group);
          shown = true;
        }
      }
      if (!shown) await this.#send(connection, projects.length ? 'There are no running tasks you can stop here.' : 'No matching project.', thread);
      return true;
    }
    let matches = await this.#resolveTask(connection, thread, arg);
    if (!matches.length && phrase) {
      const words = arg.split(/\s+/).filter(w => w !== 'the' && w !== 'task');
      const projects = scope(await this.#visible(connection), '', topic);
      matches = (await this.store.listTasks()).filter(t => projects.some(p => p.id === t.project) && backlogMove(t) && words.length && words.every(w => t.title.toLowerCase().includes(w)));
      if (!matches.length) return false;
    }
    if (matches.length !== 1) {
      if (phrase && matches.length) await this.#stopList(connection, thread, 'Choose a task', matches, false);
      else await this.#send(connection, matches.length ? 'Send the full task number: ' + matches.map(t => t.id).join(', ') : 'No matching task. Send a task number such as ibird-0042.', thread);
      return true;
    }
    const task = matches[0], move = backlogMove(task);
    if (move === 'stop' || phrase || stop) {
      await this.#stopChoice(connection, thread, task, transitionStamp(await this.store.readEvents(task.id)), phrase || move === 'to-backlog');
    } else {
      const ref = await this.#display(connection, thread, 'Working…', [], { target: task.project });
      await this.#moveBack(connection, ref, task, false);
    }
    return true;
  }
  async #stopList(connection: Connection, thread: number | undefined, title: string, tasks: Task[], groupStop: boolean) {
    const rows = tasks.map((t, i) => [[(backlogMove(t) === 'stop' ? 'Stop ' : 'Move to backlog ') + t.id, 'stop-' + i]]);
    if (groupStop) rows.push([['Stop all ' + tasks.length + ' and move to backlog', 'stop-all']]);
    rows.push([['Never mind', 'never-mind']]);
    await this.#display(connection, thread, html([title, ...tasks.map(t => t.id + ' ' + t.title.slice(0, 100))].join('\n')), rows,
      { stops: tasks.map(t => t.id), groupStop, versions: await Promise.all(tasks.map(async t => transitionStamp(await this.store.readEvents(t.id)) + '/' + t.state)) });
  }
  async #stopChoice(connection: Connection, thread: number | undefined, task: Task, version: string, proposalMove: boolean, old?: MessageRoute) {
    try { await this.store.assertCanMoveToBacklog(task); }
    catch (error) {
      if (!(error instanceof ForemanError)) throw error;
      const ref = old ?? await this.#display(connection, thread, 'Working…', [], { target: task.project });
      await this.#finish(connection, ref, 'Could not move ' + task.id + ': ' + error.message);
      return;
    }
    const move = backlogMove(task);
    const rows = [[[move === 'stop' ? 'Stop and move to backlog' : 'Move to backlog', move === 'stop' ? 'stop-backlog' : 'to-backlog']]];
    if (!proposalMove && transition(task, 'cancel').ok) rows.push([['Stop and cancel', 'cancel']]);
    rows.push([['Never mind', 'never-mind']]);
    await this.#display(connection, thread, html((move === 'stop' ? 'Stop ' : 'Move to backlog: ') + task.id + ' ' + task.title + '?'), rows,
      { stopChoice: true, proposalMove, task: task.id, target: task.project, state: task.state, version }, old);
  }
  async #moveResult(connection: Connection, task: Task, stop: boolean) {
    try { await this.store.editTask(task.id, { backlog: true, stop_running: stop }); }
    catch (error) {
      if (!(error instanceof ForemanError)) throw error;
      return 'Could not move ' + task.id + ': ' + error.message;
    }
    const visible = await this.#visible(connection);
    const waiting = (await this.store.listTasks()).filter(t => visible.some(p => p.id === t.project) && t.after?.includes(task.id) && ['inbox', 'plan-ready', 'queued'].includes(t.state));
    let result = task.id + (stop ? ' stopped and moved to the backlog.' : ' moved to the backlog.');
    if (task.state === 'planning') result += ' Planning starts again when you start it.';
    if (task.state === 'running' || task.state === 'queued') result += ' Its plan and the work on its branch are kept.';
    return [result,
      ...waiting.map(t => t.id + ' was waiting for this; it now waits for ' + task.id + ', which is in the backlog.')].join('\n');
  }
  async #finish(connection: Connection, ref: MessageRoute, text: string) {
    await this.#display(connection, ref.thread, html(text), [], { active: false }, ref);
  }
  async #moveBack(connection: Connection, ref: MessageRoute, task: Task, stop: boolean) {
    await this.#closeRoute(ref);
    await this.#finish(connection, ref, await this.#moveResult(connection, task, stop));
  }
  async #visible(connection: Connection) {
    const [projects, secrets] = await Promise.all([this.store.listProjects(), readSecrets(this.store)]);
    return visibleProjects(projects, secrets, connection.owner_id!);
  }
  async #display(connection: Connection, thread: number | undefined, text: string, rows: string[][][], fields: Partial<MessageRoute>, old?: MessageRoute, url?: string) {
    // Bind each keyboard to the task ids and versions it displayed, even after a page changes.
    const same = old && Object.entries(fields).every(([key, value]) => JSON.stringify(old[key as keyof MessageRoute]) === JSON.stringify(value));
    const id = same ? old.id : randomBytes(5).toString('hex');
    const reply_markup = { inline_keyboard: rows.map(row => row.map(([label, action]) => action === 'open' && url
      ? openButton(id, url) : { text: label, callback_data: 'f:' + id + ':' + action })) };
    const body = { chat_id: connection.chat_id, parse_mode: 'HTML', text, reply_markup };
    let message = old?.message;
    if (old) await this.#call(connection.token, 'editMessageText', { ...body, message_id: message });
    else message = (await this.#call(connection.token, 'sendMessage', { ...body, message_thread_id: thread })).message_id;
    const route: MessageRoute = { id, message: message!, thread, bot: connection.bot, chat: connection.chat_id!, project: connection.project, active: true, ...fields };
    if (!same) await this.#updateRouting(state => {
      if (old) state.messages = state.messages.filter(r => r.id !== old.id);
      state.messages.push(route);
    });
    return route;
  }
  async #startTask(connection: Connection, thread: number | undefined, task: Task) {
    if (!inBacklog(task)) { await this.#send(connection, html(task.id + ' already started: ' + task.state + '.'), thread); return; }
    try {
      const started = await this.store.editTask(task.id, { backlog: false });
      const board = await collect(this.store, await this.#visible(connection), this.#live?.());
      const reason = board.reason(started);
      const dependency = started.state === 'inbox' && board.dependencyFor(started);
      const outcome = reason ? reason + '.' : dependency ? 'It waits for ' + dependency + ' to land before coding.' : started.state === 'inbox' ? 'Planning now.' : 'Queued to start.';
      await this.#send(connection, html('Started ' + task.id + '. ' + outcome), thread);
    } catch (error) {
      await this.#send(connection, html(error instanceof ForemanError ? error.message : 'Could not start the task. Check its card.'), thread);
    }
  }
  #cardActions(task: Task) {
    return [...telegramActions(task).filter(key => !isApproval(key)), 'open'];
  }
  async #card(connection: Connection, thread: number | undefined, task: Task, old?: MessageRoute) {
    const board = await collect(this.store, await this.#visible(connection), this.#live?.());
    const events = await this.store.readEvents(task.id);
    const activity = events.findLast(e => e.type === 'activity') ?? events.at(-1);
    const working = board.working.some(t => t.id === task.id);
    const project = await this.store.getProject(task.project);
    const detail = task.needs_you_reason || (working ? 'Working now' : board.reason(task));
    const stage = stageHistory(task, events, []).current.stage;
    const url = await this.#taskURL(task.id);
    const text = [`${task.id} (${telegramLine(project.name, 80)})`, inBacklog(task) ? 'In the backlog' : telegramState(task, stage), telegramLine(task.title), telegramLine(detail),
      ...(task.questions ?? []).slice(0, 4).map(question => telegramLine(question)), activity && 'Last activity: ' + telegramLine(activity.text),
      openLine(url)].filter(Boolean).map(html).join('\n');
    const rows = this.#cardActions(task).map(action => [[actionLabel(task, action), action]]);
    await this.#display(connection, thread, text, rows, { card: true, task: task.id, target: task.project, state: task.state, version: transitionStamp(events) }, old, url);
  }
  async #callback(connection: Connection, callback: any) {
    const match = callback.data?.match(/^f:([a-f0-9]+):([a-z0-9-]+)$/); if (!match) return;
    const ref = (await this.#routing()).messages.find(ref => ref.bot === connection.bot && ref.project === connection.project && ref.id === match[1] && ref.chat === callback.message.chat.id && ref.message === callback.message.message_id);
    const action = match[2];
    const oldRoute = ref && (ref.incoming || ref.stops || ref.stopChoice || ref.list || ref.draft || ref.choices ||
      ref.ticket || ref.intake || ref.rename || ref.note || ref.confirmCancel || ref.prefill !== undefined);
    if (ref && !oldRoute && !ref.answer && (ref.task || ref.proposal) && action === 'open') {
      const name = (await this.store.getProject(ref.target ?? ref.project)).name;
      const subject = ref.task ? taskSubject(ref.task, name) : telegramLine(name, 80);
      await this.#send(connection, html(`${subject}\n${openLine(await this.#routeURL(ref))}`), ref.thread, { reply_parameters: { message_id: ref.message } }, '');
      await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
      return;
    }
    if (!ref?.active || oldRoute) {
      if (isApproval(action)) throw new ForemanError(unavailable, 409);
      await this.#onBoard(connection, callback.message, ref, callback.id);
      return;
    }
    const save = action === 'save-backlog' && ref.answer?.suggestion !== undefined;
    if (!save && (!ref.task || ref.answer || ref.proposal || isApproval(action) && (ref.card || ref.state !== 'plan-ready') || !(keptActions.includes(action) || /^choose-\d+$/.test(action)))) {
      await this.#onBoard(connection, callback.message, ref, callback.id);
      return;
    }
    const task = ref.task ? await this.store.getTask(ref.task).catch(error => { if (error.code !== 'NOT_FOUND') throw error; }) : undefined;
    if (ref.task && (!task || task.state !== ref.state || transitionStamp(await this.store.readEvents(ref.task)) !== ref.version)) {
      await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: unavailable });
      return;
    }
    if (save) {
      const { id, suggestion } = ref.answer!;
      const result = await suggestedTasks(this.store, task ? 'task' : 'project', task?.id ?? ref.project, 'chat', id, { indexes: [suggestion], mode: 'backlog' });
      await this.#backlogReceipt(connection, ref.thread, result.tasks![0]);
      await this.#closeRoute(ref);
      await this.#call(connection.token, 'editMessageReplyMarkup', { chat_id: ref.chat, message_id: ref.message, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    } else if (!task || !telegramActions(task).includes(action)) {
      if (isApproval(action)) throw new ForemanError(unavailable, 409);
      await this.#onBoard(connection, callback.message, ref, callback.id);
      return;
    } else if (action === 'to-backlog') await this.#moveBack(connection, ref, task, false);
    else await this.#apply(connection, ref, task, action);
    await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
  }
  async #onBoard(connection: Connection, message: any, ref?: MessageRoute, callbackId?: string) {
    const text = 'This is done on the board now. Nothing was changed.';
    if (callbackId) await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callbackId, text });
    const project = await this.store.getProject(ref?.target ?? connection.project);
    const subject = ref?.task ? taskSubject(ref.task, project.name) : telegramLine(project.name, 80);
    const url = await (ref?.task ? this.#taskURL(ref.task) : this.#portalURL('/p/' + encodeURIComponent(project.id)));
    await this.#send(connection, html(`${subject}\n${text}\n${openLine(url)}`), ref?.thread ?? message.message_thread_id,
      { reply_parameters: { message_id: message.message_id } }, '');
  }
  async #portalURL(path: string) { return boardOrigin(await this.store.readSettings()) + path; }
  #taskURL(id: string) { return this.#portalURL(`/t/${encodeURIComponent(id)}`); }
  #routeURL(ref: MessageRoute) { return ref.task ? this.#taskURL(ref.task) : this.#portalURL(`/p/${encodeURIComponent(ref.project)}/context`); }
  async #apply(connection: Connection, ref: MessageRoute, task: Task, button: string) {
    const action = button === 'retry' || button === 'more-budget' || isApproval(button) ? button : 'choose';
    const index = Number(button.slice(7));
    const note = action === 'choose' ? choiceNote(task.decision!.choices[index]) : undefined;
    const result = await this.store.transition(task.id, action, note, {
      state: ref.state, event: ref.version,
      beforeSave: async current => {
        if (!telegramActions(current).includes(button) || action === 'choose' && choiceNote(current.decision!.choices[index]) !== note) {
          throw new ForemanError(unavailable, 409);
        }
      },
    });
    if (!result.ok) throw new ForemanError(unavailable, 409);
    if (ref.card) {
      const parent = ref.parent && (await this.#routing()).messages.find(r => r.id === ref.parent);
      await this.#card(connection, ref.thread, await this.store.getTask(ref.task!), parent || ref);
      if (parent) await this.#closeRoute(ref);
    }
    // The saved transition listener edits the original notification and invalidates all its note prompts.
  }
  async #command(connection: Connection, message: any, command: string) {
    if (command === 'start') {
      await this.#send(connection, pairingHint, message.message_thread_id, {}, '');
      return;
    }
    const project = await this.store.getProject(connection.project);
    await this.#send(connection, ['You can simply write to Foreman in plain words.', `<b>Foreman${connection.is_forum && message.message_thread_id && connection.thread === message.message_thread_id ? ' for ' + html(project.name) : ''}. What you can send here:</b>`, ...COMMANDS.map(item => `• /${html(item.command)} — ${html(item.description)}`), 'To add a story to an open feature, put its branch before the description, for example /new feature/background-assets Add a loading indicator.'].join('\n'), message.message_thread_id, {}, '');
  }
  async #replace(task: Task, action: string, version: string) {
    const replacement = await this.store.createTask(task.project, { title: task.title, request: task.request, feature: task.feature, links: task.links, after: task.after, backlog: true, kind: action === 'research' ? 'research' : undefined });
    try {
      for (const { name } of task.attachments) await this.store.writeAttachment(replacement.id, { name, base64: (await this.store.readAttachment(task.id, name)).toString('base64') }, 15 * 1024 * 1024);
      const stopped = await this.store.transition(task.id, 'cancel', undefined, { state: task.state, event: version });
      if (!stopped.ok) throw new Error('Task changed.');
    } catch (error) { await this.store.transition(replacement.id, 'cancel'); throw error; }
    return task.backlog ? replacement : await this.store.editTask(replacement.id, { backlog: false });
  }
  async #closeRoute(ref: MessageRoute) {
    await this.#updateRouting(state => { const route = state.messages.find(r => r.id === ref.id); if (route) route.active = false; });
  }
  async #prompt(connection: Connection, thread: number | undefined, text: string, fields: Partial<MessageRoute>, buttons?: string[][]) {
    const id = randomBytes(5).toString('hex');
    const reply_markup = buttons ? { inline_keyboard: buttons.map(([text, action]) => [{ text, callback_data: `f:${id}:${action}` }]) } : { force_reply: true };
    const result = await this.#send(connection, text, thread, { reply_markup });
    await this.#updateRouting(state => state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, thread, message: result.message_id, project: connection.project, active: true, ...fields }));
    return id;
  }
  async #intake(connection: Connection, message: any, args: string) {
    const prefix = /^(quick|full):[ \t]?/i.exec(args);
    const lane = prefix ? prefix[1].toLowerCase() === 'quick' ? 'fast' : 'full' : undefined;
    const description = args.slice(prefix?.[0].length ?? 0);
    const match = /^(feature\/[a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+|$)/.exec(description);
    const text = description.slice(match?.[0].length ?? 0);
    if (!text.trim()) throw new ForemanError('Describe the task after the command.');
    const task = await this.store.createTask(connection.project, { title: fallbackTitle(text), request: text, feature: match?.[1], lane, backlog: true });
    await this.#backlogReceipt(connection, message.message_thread_id, task, message.photo?.length || message.document);
  }
  async #backlogReceipt(connection: Connection, thread: number | undefined, task: Task, picture = false) {
    const lines = [`Saved ${task.id} to the backlog: ${task.title}`, 'Nothing starts until you start it on the board.', openLine(await this.#taskURL(task.id))];
    if (picture) lines.push('The picture was not saved. You can add it on the task page.');
    await this.#send(connection, html(lines.join('\n')), thread, {}, '');
  }
  async #finishDraft(connection: Connection, thread: number | undefined, draft: Draft) {
    if (draft.questions.length) {
      await this.#prompt(connection, thread, draft.questions.map((q, i) => (i + 1) + '. ' + html(q)).join('\n') + '\nReply with your answers and I’ll create the task.', { draft });
      return;
    }
    const task = await this.store.createTask(connection.project, { title: draft.title, request: draft.text, feature: draft.feature, backlog: draft.backlog, lane: draft.lane, links: draft.links, kind: draft.research ? 'research' : undefined });
    if (draft.photo?.length || draft.document) await this.#photo(connection, { ...draft, message_id: draft.source }, task.id);
    for (const media of draft.mediaReplies ?? []) await this.#photo(connection, media, task.id);
    await this.#confirm(connection, thread, task);
    await this.#updateRouting(state => state.messages.push({ id: randomBytes(5).toString('hex'), bot: connection.bot, chat: connection.chat_id!, message: draft.source, thread, project: task.project, task: task.id, incoming: true, intake: true, active: true }));
    return task;
  }
  async #confirm(connection: Connection, thread: number | undefined, task: Task) {
    const project = await this.store.getProject(task.project);
    const move = backlogMove(task);
    await this.#prompt(connection, thread, `<b>Created ${html(task.id)}: ${html(task.title)}</b>\nProject: ${html(project.name)}\nKind: ${task.kind ?? 'change'}${task.backlog ? '\nIn backlog' : ''}\nReply to add to the request.`, { task: task.id, intake: true },
      [['Rename', 'rename'], task.kind === 'research' ? ['Make it a change', 'change'] : ['Make it research', 'research'], ...(move ? [[labels[move], 'backlog']] : []), ['Cancel', 'cancel']]);
  }
  async #photo(connection: Connection, message: any, taskId: string) {
    try {
      const photo = message.document ?? message.photo.at(-1); if (photo.file_size > 15 * 1024 * 1024) throw new Error();
      const file = await this.#call(connection.token, 'getFile', { file_id: photo.file_id });
      if (!file.file_path || file.file_size > 15 * 1024 * 1024 || !/^[\w./-]+$/.test(file.file_path) || file.file_path.split('/').includes('..')) throw new Error();
      const response = await this.#fetch(`https://api.telegram.org/file/bot${connection.token}/${file.file_path}`, { signal: AbortSignal.timeout(30000), redirect: 'error' });
      const bytes = await limitedBytes(response, 15 * 1024 * 1024);
      const name = message.document ? 'telegram-' + message.message_id + '-' + String(photo.file_name || photo.file_unique_id || 'document').replace(/[^\w.-]/g, '_').slice(0, 150) : 'telegram-' + String(photo.file_unique_id ?? message.message_id).replace(/[^\w-]/g, '_').slice(0, 100) + '.jpg';
      await this.store.writeAttachment(taskId, { name, base64: bytes.toString('base64') }, 15 * 1024 * 1024);
    } catch { await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'telegram-photo', text: 'Could not download a Telegram attachment; it was unavailable or larger than 15 MB.', data: {} }); }
  }
}
