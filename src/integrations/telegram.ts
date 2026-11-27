import { collect, inBacklog, kinds, parseRequest, render, scope, visibleProjects, type Kind, type Live } from './telegram-lists.ts';
import { fallbackTitle, guessKind, inferIntake, parseLane, retitleLater } from '../worker/intake.ts';
import { decideProposal, getProposal, listProposals } from '../core/proposals.ts';
import type { Proposal } from '../core/proposals.ts';
import { projectChatTask } from '../worker/index.ts';
import { randomInt, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ForemanError, atomicWrite, withLock, transitionStamp, transition } from '../core/index.ts';
import type { ForemanStore, Task, TaskEvent, Action, State, Change } from '../core/index.ts';
import { textFile } from '../core/files.ts';
import { readSecrets, updateSecrets, projectConnections } from '../core/settings.ts';
import type { Secrets, TelegramBot, TelegramConnection } from '../core/settings.ts';
import type { Jira } from './jira.ts';
import { limitedBytes } from './http.ts';
import type { Transport } from './http.ts';
import { recentStopRecommendation } from '../server/rework.ts';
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
  list?: { kind: Kind; filter: string; page: number }; items?: string[]; versions?: string[]; card?: boolean; target?: string;
  intake?: boolean; rename?: boolean; draft?: Draft; choices?: string[];
  stopChoice?: boolean; proposalMove?: boolean; stops?: string[]; groupStop?: boolean;
  confirmCancel?: boolean; proposal?: string; task?: string; chatMessage?: string; chatNoticeAt?: number; chatNoticeReason?: string; chatFollowedUp?: boolean; prefill?: string; state?: State; version?: string; note?: Action; parent?: string; ticket?: string; active: boolean;
}
interface Routing { messages: MessageRoute[]; notified: Record<string, string> }
const labels: Record<string, string> = { stop: 'Stop', 'to-backlog': 'To backlog', choose: 'Answered', 'choose-own': 'Answer in my own words', 'stop-here': 'Stop here, nothing more needed', 'follow-up': 'Ask a follow-up', finish: 'Done', answer: 'Answer questions', approve: 'Approve the plan', 'approve-later': 'Approve and save to backlog', 'change-plan': 'Change the plan', accept: 'Accept', 'accept-anyway': 'Accept anyway', 'request-changes': 'Request changes', retry: 'Try again', 'retry-note': 'Try again with a note', 'more-budget': 'Give it more time', 'use-resolution': 'Approve this result and land', 'resolve-myself': "I'll resolve it myself", cancel: 'Cancel and clean up', import: 'Import', open: 'Open' };
const messageTextLimit = 4000;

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

export function telegramState(task: Task, stage: string) {
  const words: Partial<Record<State, string>> = {
    ready: task.kind === 'research' ? 'Report ready' : task.kind === 'batch' ? 'Batch plan ready' : 'Ready for you',
    stuck: 'Stuck in ' + stage, decision: 'Needs your decision', questions: 'Has questions for you',
    'plan-ready': 'Plan ready for you', done: task.landed_commit ? 'Landed' : 'Done', cancelled: 'Cancelled',
  };
  return words[task.state] ?? stage;
}

const taskSubject = (id: string, project: string) => `${id} (${telegramLine(project, 80)})`;

function taskNotice(task: Task, project: string, staged: ReturnType<typeof taskStages>, recommended?: string) {
  const state = task.state === 'done' ? 'Landed' : telegramState(task, staged.current_stage);
  const header = `${taskSubject(task.id, project)}\n${state}\n${telegramLine(task.title, 100)}`;
  if (task.state === 'done') return header;
  if (task.state === 'ready') {
    const { working_ms, waiting_ms } = staged.stage_time;
    return `${header}\n${preview(task.result) || 'Open Foreman to see the result.'}\n${telegramMinutes(working_ms)} working, ${telegramMinutes(waiting_ms)} waiting`;
  }
  if (task.state === 'stuck' || task.state === 'decision') {
    const reason = preview(task.decision?.headline || task.needs_you_reason);
    const [first, second] = reason.split(/(?<=[.!?])\s+/);
    const sentence = (text: string) => text + (/[.!?…]$/.test(text) ? '' : '.');
    const why = first ? sentence(first) : 'Foreman paused this task.';
    const detail = preview(task.decision?.report ?? '').split(/(?<=[.!?])\s+/, 1)[0];
    const next = second ? sentence(second) : detail && detail !== first ? sentence(detail)
      : task.decision?.gate ? 'Open the task to see the findings and move work to a follow-up.'
      : task.gates?.some(gate => gate.status === 'failed') ? 'Open the task to see what failed.' : 'Foreman is waiting for you to choose how to continue.';
    return `${header}\n${why}\n${next}\n${recommended ? 'Recommended: ' + telegramLine(recommended) : 'No recommendation yet.'}`;
  }
  if (task.state === 'questions') return `${header}\n${(task.questions ?? []).slice(0, 4).map((question, i) => `${i + 1}. ${telegramLine(question, 120)}`).join('\n')}\nTap Answer questions to reply, or Open to read them in Foreman.`;
  return `${header}\nPlan: ${preview(task.plan) || 'Open Foreman to review the plan.'}`;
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
  const move = backlogMove(task);
  return [...taskActions(task), ...(move ? [move] : [])];
}
function taskActions(task: Task): string[] {
  if (task.kind === 'research' && task.state === 'ready') return ['finish', 'follow-up'];
  if (task.state === 'decision') {
    const choices = (task.decision?.choices ?? []).flatMap((_, i) => task.decision?.gate && [1, 2].includes(i) ? [] : ['choose-' + i]);
    return [...choices, 'choose-own', 'stop-here', 'cancel'];
  }
  if (task.state === 'questions') return ['answer', 'cancel'];
  if (task.state === 'plan-ready') return task.plan_stale ? ['change-plan', 'approve', 'cancel'] : ['approve', 'approve-later', 'change-plan', 'cancel'];
  if (task.state === 'ready') return [transition(task, 'accept').ok && 'accept', transition(task, 'request-changes').ok && 'request-changes', 'cancel'].filter((key): key is string => Boolean(key));
  if (task.state === 'stuck') {
    const merge = transition(task, 'resolve-myself').ok ? ['resolve-myself'] : [];
    const budget = /budget|time|token/i.test(task.needs_you_reason) && !task.needs_you_reason.startsWith('The push was rejected:');
    return [...merge, ...(budget && transition(task, 'more-budget').ok ? ['more-budget'] : []), ...(transition(task, 'retry').ok ? ['retry', 'retry-note'] : []), ...['accept-anyway', 'accept', 'cancel'].filter(action => transition(task, action as Action).ok)];
  }
  return [];
}
/** The commands Telegram shows when the owner types "/" (registered with each bot when its polling starts). */
const COMMANDS = [
  { command: 'research', description: 'Research a question: /research question' },
  { command: 'new', description: 'Describe a task. Use quick: or full: to choose the process, or backlog: to save it.' },
  { command: 'status', description: 'What is running and what is waiting for you' },
  { command: 'running', description: 'Working tasks and tasks waiting to start' },
  { command: 'needs', description: 'Tasks waiting for your answer or approval' },
  { command: 'backlog', description: 'Browse and start saved tasks' },
  { command: 'next', description: 'See the queue and what could start now' },
  { command: 'stop', description: 'Choose how to stop a task by number, or list running tasks with /stop all' },
  { command: 'backlog_task', description: 'Move a task to the backlog by number' },
  { command: 'start_task', description: 'Start a backlog task by number' },
  { command: 'tickets', description: 'Open Jira tickets you can start from' },
  { command: 'task', description: 'Turn this conversation into a task' },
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
      const previous = (await this.#routing()).messages.filter(ref => ref.bot === connection.bot && ref.task === task.id && ref.active && !ref.card && !ref.stopChoice && !ref.incoming && ref.state === event.data.from && ref.version === previousVersion);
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
    const result = await this.#send(connection, html(text), thread, { reply_markup: { inline_keyboard: [['Approve', 'Reject', 'Open'].map(label => ({ text: label, callback_data: `f:${id}:${label.toLowerCase()}` }))] } }, '');
    await this.#updateRouting(state => { state.notified['proposal:' + proposal.id] = 'open'; state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread, project: proposal.project, proposal: proposal.id, active: true }); });
  }
  #chatChanged = (change: Change) => {
    if (!change.chat) return;
    const { scope, id, message } = change.chat;
    this.#enqueue(async () => {
      const ref = (await this.#routing()).messages.findLast(ref => ref.chatMessage === (message.reply_to ?? message.id));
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
      const action = message.suggest_action;
      const name = (await this.store.getProject(task?.project ?? id)).name;
      const subject = task ? taskSubject(task.id, name) : telegramLine(name, 80);
      const lines = message.text.split('\n').flatMap(line => {
        if (!line.trim().startsWith('|')) return [telegramText(line)];
        const cells = line.split('|').map(cell => cell.trim()).filter(Boolean);
        return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [telegramText(cells.join(', '))];
      });
      const result = await this.#send(connection, html([subject, ...lines].join('\n')), ref.thread, {
        reply_parameters: { message_id: ref.message },
        ...(action ? { reply_markup: { inline_keyboard: [[{ text: labels[action], callback_data: `f:${routeId}:${action}` }]] } } : {}),
      }, '');
      if (message.role === 'agent') {
        const ownerText = task ? (await this.store.readChat(scope, id)).find(m => m.id === message.reply_to)?.text : undefined;
        const version = task ? transitionStamp(await this.store.readEvents(id)) : undefined;
        await this.#updateRouting(state => state.messages.push({ ...ref, id: routeId, message: result.message_id, incoming: false, chatMessage: undefined, task: task?.id, state: task?.state, version, active: true, prefill: action ? ownerText : undefined }));
      }
    });
  };
  async #editChoice(connection: Connection, ref: MessageRoute, title: string, choice: string) {
    const project = (await this.store.getProject(ref.target ?? ref.project)).name;
    const subject = ref.task ? taskSubject(ref.task, project) : telegramLine(project, 80);
    const body = html(`${subject}\nChosen: ${telegramLine(choice)}\n${telegramLine(title, 100)}`);
    await this.#call(connection.token, 'editMessageText', { parse_mode: 'HTML', chat_id: ref.chat, message_id: ref.message, text: body, reply_markup: { inline_keyboard: [[{ text: 'Open', callback_data: `f:${ref.id}:open` }]] } });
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
    const current = await this.store.getTask(task.id); if (current.state !== task.state) return;
    const events = await this.store.readEvents(task.id);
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
    const recommendationText = recommended ? `${actionLabel(task, recommended)}${first === 'open' ? '. Tap Open to use this choice.' : ''}` : undefined;
    const notice = taskNotice(task, project.name, staged, recommendationText);
    const keyboard = [first, ...keys.filter(key => key !== first)].map(key => [{ text: telegramLine(actionLabel(task, key), 64), callback_data: `f:${id}:${key}` }]);
    const result = await this.#send(connection, html(notice), thread, { reply_markup: { inline_keyboard: keyboard } }, '');
    await this.#updateRouting(state => { state.notified[task.id] = version; state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread, project: task.project, task: task.id, state: task.state, version, active: keys.length > 0 }); });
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
      (!callback && message?.reply_to_message ? routes.findLast(r => r.bot === botId && r.chat === chat.id && r.active && r.draft?.source === message.reply_to_message.message_id) : undefined);
    const body = message?.text || message?.caption || '';
    const request = !message?.reply_to_message || body.startsWith('/') ? parseRequest(body) : undefined;
    const general = !incoming.message_thread_id || incoming.message_thread_id === 1;
    const generalCommand = request || body.startsWith('/') && !/^\/(tickets|task)(?:@|\s|$)/.test(body);
    let candidates: Connection[] = [];
    for (const project of Object.keys(secrets.projects ?? {})) {
      const c = await this.#connection(project, secrets);
      if (!c || c.bot !== botId || c.owner_id !== sender.id || c.chat_id !== chat.id) continue;
      const topic = c.thread !== undefined && c.thread === incoming.message_thread_id;
      if (ref ? ref.project === project : !c.is_forum || topic || general && generalCommand) candidates.push(c);
    }
    if (!candidates.length) return;
    let connection = candidates[0];
    if (ref?.target && !(await this.#visible(connection)).some(p => p.id === ref.target)) return;
    if (callback) {
      try { await this.#callback(connection, callback); }
      catch { await this.#call(token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'Could not complete that action. Try again shortly.' }); }
      return;
    }
    if (!message) return;
    const text = message.text || message.caption || '';
    if (request?.kind === 'stop' || request?.kind === 'tobacklog') {
      if (await this.#stopRequest(connection, message.message_thread_id, request.arg, request.kind === 'stop', !!request.phrase)) return;
    } else if (request) {
      const thread = message.message_thread_id;
      if (request.kind === 'card' || request.kind === 'start') {
        const matches = await this.#resolveTask(connection, thread, request.arg);
        if (matches.length !== 1) await this.#send(connection, matches.length ? 'Send the full task number: ' + matches.map(t => t.id).join(', ') : 'No matching task. Send a task number such as ibird-0042.', thread);
        else if (request.kind === 'start') await this.#startTask(connection, thread, matches[0]);
        else await this.#card(connection, thread, matches[0]);
      } else await this.#list(connection, message.message_thread_id, request.kind, request.arg, 0);
      return;
    }
    if (/^\/(?:help|start)(?:@\w+)?$/i.test(text)) { await this.#command(connection, message, 'help', ''); return; }
    if (text.startsWith('/') && !/^\/(?:new|research|tickets|task)(?:@\w+)?(?:\s|$)/.test(text)) {
      await this.#send(connection, 'I don’t know ' + html(text.split(/\s/)[0]) + '. Send /help to see what I can do.', message.message_thread_id); return;
    }
    const commandMatch = text.match(/^\/(new|research|status|tickets|task|help|start)(?:@\w+)?(?:\s([\s\S]*))?$/);
    if (commandMatch && !connection.is_forum) {
      const args = commandMatch[2] ?? '';
      const selector = ['new', 'research'].includes(commandMatch[1]) ? args.includes(':') ? args.slice(0, args.indexOf(':')).trim() : '' : args.trim();
      const projects = await this.store.listProjects();
      const selected = candidates.find(c => projects.some(p => p.id === c.project && (p.id === selector || p.name.toLowerCase() === selector.toLowerCase())));
      if (selected) { connection = selected; candidates = [selected]; if (['new', 'research'].includes(commandMatch[1])) commandMatch[2] = args.slice(args.indexOf(':') + 1).replace(/^[ \t]/, ''); else commandMatch[2] = ''; }
    }
    if (commandMatch && ['new', 'research'].includes(commandMatch[1])) {
      try { await this.#intake(candidates, message, commandMatch[2] ?? '', commandMatch[1] === 'research'); }
      catch (error) { await this.#send(connection, html(error instanceof ForemanError ? error.message : 'Could not create the task. Please try again.'), message.message_thread_id); }
      return;
    }
    if (ref?.draft) {
      if (ref.active && ref.draft.source === message.reply_to_message?.message_id) {
        await this.#updateRouting(state => {
          const draft = state.messages.find(r => r.id === ref.id)?.draft;
          if (!draft) return;
          draft.links = [...new Set([...draft.links, ...messageLinks(message)])].slice(0, 20);
          if (message.photo?.length || message.document) (draft.mediaReplies ??= []).push({ message_id: message.message_id, photo: message.photo, document: message.document });
        });
        return;
      }
      if (ref.active && !ref.choices && text.trim()) {
        const task = await this.#finishDraft(connection, ref.thread, { ...ref.draft, links: [...new Set([...ref.draft.links, ...messageLinks(message)])].slice(0, 20), text: ref.draft.text + '\n\nAnswers:\n' + text, questions: [] });
        if (task && (message.document || message.photo?.length)) await this.#photo(connection, message, task.id);
        await this.#closeRoute(ref);
      }
      return;
    }
    if (candidates.length > 1) {
      const names = await Promise.all(candidates.map(async c => (await this.store.getProject(c.project)).name));
      await this.#send(connection, `Which project do you mean? ${html(names.join(', '))}. Name it with /new project: title, /status project, /tickets project, or /task project.`, message.message_thread_id);
      return;
    }
    const reply = ref;
    if (reply?.intake && !reply.active) return;
    if (reply?.task && (message.photo?.length || message.document)) await this.#photo(connection, message, reply.task);
    const command = commandMatch;
    if (command) {
      try { await this.#command(connection, message, command[1], command[2] ?? ''); }
      catch (error) { await this.#send(connection, `<b>${html(error instanceof ForemanError ? error.message : 'Could not complete that command. Try again shortly.')}</b>`, message.message_thread_id); }
      return;
    }
    if (!text || text.startsWith('/')) return;
    if (reply?.task) {
      try {
        const links = reply.intake ? messageLinks(message) : [];
        if (links.length) await this.store.updateTask(reply.task, t => ({ ...t, links: [...new Set([...(t.links ?? []), ...links])].slice(0, 20) }));
        if (reply.rename) {
          if (reply.active) { await this.store.editTask(reply.task, { title: text }); await this.#closeRoute(reply); await this.#send(connection, 'Renamed to ' + html(text), reply.thread); }
        } else if (reply.intake && !reply.incoming && !reply.confirmCancel) {
          await this.store.amendTask(reply.task, text);
        } else if (reply.note && reply.active) {
          await this.#send(connection, 'Received. Foreman has your note.', reply.thread, { reply_parameters: { message_id: message.message_id } }, '').catch(() => {});
          await this.#apply(connection, reply, reply.note, text);
        } else if (!reply.note) {
          await this.store.sendChat('task', reply.task, text, [], 'telegram', sent =>
            this.#updateRouting(state => state.messages.push({ ...reply, id: randomBytes(5).toString('hex'), message: message.message_id, incoming: true, intake: undefined, note: undefined, chatMessage: sent.id, chatNoticeAt: undefined, chatNoticeReason: undefined, chatFollowedUp: undefined, active: true })));
        }
      } catch (error) { await this.#send(connection, `<b>${html(error instanceof ForemanError ? error.message : 'Could not send that message.')}</b>`, message.message_thread_id); }
    } else if (!message.reply_to_message) {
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
  async #display(connection: Connection, thread: number | undefined, text: string, rows: string[][][], fields: Partial<MessageRoute>, old?: MessageRoute) {
    // Bind each keyboard to the task ids and versions it displayed, even after a page changes.
    const same = old && Object.entries(fields).every(([key, value]) => JSON.stringify(old[key as keyof MessageRoute]) === JSON.stringify(value));
    const id = same ? old.id : randomBytes(5).toString('hex');
    const reply_markup = { inline_keyboard: rows.map(row => row.map(([label, action]) => ({ text: label, callback_data: 'f:' + id + ':' + action }))) };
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
  async #list(connection: Connection, thread: number | undefined, kind: Kind, filter: string, page: number, old?: MessageRoute) {
    const visible = await this.#visible(connection);
    const projects = scope(visible, filter, connection.is_forum && thread && connection.thread === thread ? connection.project : undefined);
    const board = await collect(this.store, projects, this.#live?.(), visible);
    const view = render(kind, board, projects, page, html);
    const rows: string[][][] = [];
    if (kind === 'status') rows.push([['Running','show-running'], ['Needs you','show-needs'], ['Backlog','show-backlog'], ['Next','show-next']]);
    view.items.forEach((task, i) => {
      const row = [[task.id, 'card-' + i]];
      if (inBacklog(task)) row.push(['Start ' + task.id, 'start-' + i]);
      const move = backlogMove(task);
      if (move) row.push([move === 'stop' ? 'Stop ' + task.id : labels[move], (move === 'stop' ? 'stop-' : 'tobacklog-') + i]);
      if (kind === 'needs') for (const action of telegramActions(task).filter(a => ['approve', 'accept', 'answer'].includes(a))) row.push([labels[action], action + '-' + i]);
      rows.push(row);
    });
    const navigation = [['Refresh', 'refresh']];
    if (view.page) navigation.unshift(['‹ Earlier', 'page-' + (view.page - 1)]);
    if (view.page + 1 < view.pages) navigation.push(['More ›', 'page-' + (view.page + 1)]);
    rows.push(navigation);
    await this.#display(connection, thread, projects.length ? view.text : 'No matching project. Send the command without a project name to see all your tasks.', rows,
      { list: { kind, filter, page: view.page }, items: view.items.map(t => t.id), versions: await Promise.all(view.items.map(async t => transitionStamp(await this.store.readEvents(t.id)) + '/' + t.state)) }, old);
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
    const actions = telegramActions(task);
    if (inBacklog(task)) actions.push('start');
    if (!actions.includes('cancel') && transition(task, 'cancel').ok) actions.push('cancel');
    return [...actions, 'refresh'];
  }
  async #card(connection: Connection, thread: number | undefined, task: Task, old?: MessageRoute) {
    const board = await collect(this.store, await this.#visible(connection), this.#live?.());
    const events = await this.store.readEvents(task.id);
    const activity = events.findLast(e => e.type === 'activity') ?? events.at(-1);
    const working = board.working.some(t => t.id === task.id);
    const project = await this.store.getProject(task.project);
    const detail = task.needs_you_reason || (working ? 'Working now' : board.reason(task));
    const stage = stageHistory(task, events, []).current.stage;
    const text = [`${task.id} (${telegramLine(project.name, 80)})`, inBacklog(task) ? 'In the backlog' : telegramState(task, stage), telegramLine(task.title), telegramLine(detail),
      ...(task.questions ?? []).slice(0, 4).map(question => telegramLine(question)), activity && 'Last activity: ' + telegramLine(activity.text),
      'Open on your Mac: ' + this.#taskURL(task.id)].filter(Boolean).map(html).join('\n');
    const rows = this.#cardActions(task).map(action => [[action === 'start' ? 'Start' : action === 'refresh' ? 'Refresh' : actionLabel(task, action), action]]);
    await this.#display(connection, thread, text, rows, { card: true, task: task.id, target: task.project, state: task.state, version: transitionStamp(events) }, old);
  }
  async #callback(connection: Connection, callback: any) {
    const match = callback.data?.match(/^f:([a-f0-9]+):([a-z0-9-]+)$/); if (!match) return;
    const ref = (await this.#routing()).messages.find(ref => ref.bot === connection.bot && ref.project === connection.project && ref.id === match[1] && ref.chat === callback.message.chat.id && ref.message === callback.message.message_id);
    if ((ref?.task || ref?.proposal) && match[2] === 'open') {
      const name = (await this.store.getProject(ref.target ?? ref.project)).name;
      const subject = ref.task ? taskSubject(ref.task, name) : telegramLine(name, 80);
      const path = ref.task ? `/t/${encodeURIComponent(ref.task)}` : `/p/${encodeURIComponent(ref.project)}/context`;
      await this.#send(connection, html(`${subject}\nOpen on your Mac: ${this.#portalURL(path)}`), ref.thread, { reply_parameters: { message_id: ref.message } }, '');
      await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
      return;
    }
    if (!ref?.active) { await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'That action is no longer available.' }); return; }
    const action = match[2] === 'confirm-cancel' && ref.confirmCancel ? 'cancel' : match[2];
    if ((ref.stops || ref.stopChoice) && action === 'never-mind') {
      await this.#finish(connection, ref, 'Nothing was stopped.');
    } else if (ref.stops) {
      const all = action === 'stop-all' && ref.groupStop;
      const index = /^stop-(\d+)$/.exec(action);
      if (!all && (!index || !ref.stops[Number(index[1])])) return;
      const visible = await this.#visible(connection);
      const results: string[] = [];
      for (const [i, id] of ref.stops.entries()) {
        if (!all && i !== Number(index![1])) continue;
        const task = await this.store.getTask(id);
        if (!visible.some(p => p.id === task.project)) continue;
        const version = transitionStamp(await this.store.readEvents(id));
        if (ref.versions?.[i] !== version + '/' + task.state || !backlogMove(task)) results.push(id + ': That action is no longer available.');
        else if (all) results.push(await this.#moveResult(connection, task, true));
        else await this.#stopChoice(connection, ref.thread, task, version, backlogMove(task) !== 'stop', ref);
      }
      if (results.length) await this.#finish(connection, ref, results.join('\n'));
    } else if (ref.list) {
      const {kind, filter, page} = ref.list;
      const item = /^(start|card|answer|approve|accept|tobacklog|stop)-(\d+)$/.exec(action);
      if (item) {
        const id = ref.items?.[Number(item[2])];
        if (!id) return;
        const task = await this.store.getTask(id);
        if (!(await this.#visible(connection)).some(p => p.id === task.project)) return;
        if (item[1] === 'card') await this.#card(connection, ref.thread, task);
        else if (item[1] !== 'start') {
          const version = transitionStamp(await this.store.readEvents(task.id));
          if (ref.versions?.[Number(item[2])] !== version + '/' + task.state || !telegramActions(task).includes(item[1] === 'tobacklog' ? 'to-backlog' : item[1])) {
            await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'That action is no longer available.' }); return;
          }
          if (item[1] === 'stop') await this.#stopChoice(connection, ref.thread, task, version, false, ref);
          else if (item[1] === 'tobacklog') await this.#moveBack(connection, ref, task, false);
          else if (item[1] === 'answer') await this.#prompt(connection, ref.thread, html((task.questions ?? []).join('\n')) + '\nReply with your answers.', { target: task.project, task: task.id, state: task.state, version, note: 'answer' });
          else {
            const result = await this.store.transition(task.id, item[1] as Action, undefined, { state: task.state, event: version });
            if (!result.ok) await this.#send(connection, html(result.error.message), ref.thread);
            await this.#list(connection, ref.thread, kind, filter, page, ref);
          }
        } else {
          await this.#startTask(connection, ref.thread, task);
          await this.#list(connection, ref.thread, kind, filter, page, ref);
        }
      } else if (action === 'refresh' || /^page-\d+$/.test(action) || kinds.includes(action.slice(5) as Kind) && action.startsWith('show-')) {
        await this.#list(connection, ref.thread, action.startsWith('show-') ? action.slice(5) as Kind : kind, filter, action.startsWith('page-') ? Number(action.slice(5)) : action === 'refresh' ? page : 0, ref);
      }
    } else if (ref.draft && ref.choices) {
      const project = ref.choices[Number(/^pick-(\d+)$/.exec(action)?.[1])];
      const selected = project && await this.#connection(project);
      if (!selected || selected.owner_id !== connection.owner_id || selected.chat_id !== ref.chat || selected.bot !== ref.bot) return;
      await withLock(this.store.root + '/telegram-choice/' + ref.id, async () => {
        const current = (await this.#routing()).messages.find(r => r.id === ref.id);
        if (!current?.active || !current.draft) return;
        const task = await this.#finishDraft(selected, ref.thread, current.draft);
        await this.#updateRouting(state => {
          const route = state.messages.find(r => r.id === ref.id)!;
          route.active = false; route.task = task?.id;
        });
      });
    } else if (ref.proposal) {
      if (!['approve', 'reject'].includes(action)) return;
      await decideProposal(this.store, ref.proposal, action === 'approve');
    } else if (action === 'import' && ref.ticket) {
      const task = await this.#jira.importTicket(ref.project, ref.ticket);
      await this.#call(connection.token, 'editMessageText', { parse_mode: 'HTML', chat_id: ref.chat, message_id: ref.message, text: await this.#messageText(connection, `<b>Imported: ${html(task.title)}</b>`), reply_markup: { inline_keyboard: [] } });
      await this.#updateRouting(state => { const route = state.messages.find(r => r.id === ref.id)!; route.task = task.id; route.state = task.state; route.active = false; });
    } else if (ref.task) {
      const task = await this.store.getTask(ref.task), version = transitionStamp(await this.store.readEvents(ref.task));
      let allowed = ref.card ? this.#cardActions(task) : telegramActions(task);
      if (ref.stopChoice) {
        const move = backlogMove(task);
        allowed = move === 'stop' ? ['stop-backlog'] : move ? [move] : [];
        if (move === 'stop' && !ref.proposalMove && transition(task, 'cancel').ok) allowed.push('cancel');
        if (ref.confirmCancel) allowed = move === 'stop' ? ['confirm-cancel'] : [];
      }
      if (ref.card && action === 'refresh') {
        await this.#card(connection, ref.thread, task, ref);
      } else if (ref.intake && action === 'rename') {
        await this.#prompt(connection, ref.thread, 'Reply with the new title.', { task: task.id, rename: true });
      } else if (ref.intake && action === 'backlog') {
        if (backlogMove(task) === 'stop') await this.#stopChoice(connection, ref.thread, task, version, false, ref);
        else await this.#moveBack(connection, ref, task, false);
      } else if (ref.intake && ['research', 'change'].includes(action)) {
        if (!['inbox', 'planning', 'questions', 'plan-ready'].includes(task.state)) await this.#send(connection, 'It has already started. Open its task page to cancel it.', ref.thread);
        else {
          const next = await this.#replace(task, action, version);
          await this.#updateRouting(state => {
            for (const route of state.messages) if (route.task === task.id && route.intake) {
              if (route.incoming) route.task = next.id;
              else route.active = false;
            }
          });
          await this.#confirm(connection, ref.thread, next);
        }
      } else if (ref.intake && action === 'cancel' && ref.confirmCancel) {
        const stopped = await this.store.transition(task.id, 'cancel', undefined, { state: ref.state, event: ref.version });
        await this.#send(connection, stopped.ok ? 'Cancelled ' + html(task.id) + '.' : html(stopped.error.message), ref.thread);
        await this.#closeRoute(ref);
      } else if (!(ref.intake && action === 'cancel') && (task.state !== ref.state || version !== ref.version || !allowed.includes(ref.stopChoice ? match[2] : action))) {
        await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'That action is no longer available.' }); return;
      } else if (action === 'cancel' && match[2] !== 'confirm-cancel') {
        const details = task.worktree ? ` its working folder (${task.worktree}) and its branch (${task.branch})` : ' its working folder and branch';
        const warning = `<b>Cancel and clean up this task?</b> Foreman stops all its work, then permanently deletes${html(details)} with any code you haven't accepted. The task's history and usage are kept.`;
        if (ref.stopChoice) {
          await this.#display(connection, ref.thread, warning, [[['Confirm cancel and clean up', 'confirm-cancel']], [['Never mind', 'never-mind']]],
            { stopChoice: true, confirmCancel: true, task: task.id, target: task.project, state: task.state, version }, ref);
        } else {
          const id = randomBytes(5).toString('hex');
          const result = await this.#send(connection, warning, ref.thread, { reply_markup: { inline_keyboard: [[{ text: 'Confirm cancel and clean up', callback_data: `f:${id}:confirm-cancel` }]] } });
          await this.#updateRouting(state => state.messages.push({ ...ref, id, message: result.message_id, prefill: undefined, note: undefined, confirmCancel: true, state: task.state, version, parent: ref.id }));
        }
      } else if (ref.stopChoice && action === 'cancel') {
        try { await this.store.assertCanMoveToBacklog(task); }
        catch (error) {
          if (!(error instanceof ForemanError)) throw error;
          await this.#finish(connection, ref, error.message);
          await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
          return;
        }
        await this.#closeRoute(ref);
        const result = await this.store.transition(task.id, 'cancel', undefined, { state: ref.state, event: ref.version });
        await this.#finish(connection, ref, result.ok ? task.id + ' cancelled and cleaned up.' : result.error.message);
      } else if (action === 'stop') {
        await this.#stopChoice(connection, ref.thread, task, version, false, ref);
      } else if (action === 'stop-backlog' || action === 'to-backlog') {
        await this.#moveBack(connection, ref, task, action === 'stop-backlog');
      } else if (ref.card && action === 'start') {
        await this.#startTask(connection, ref.thread, task);
        await this.#card(connection, ref.thread, await this.store.getTask(task.id), ref);
      } else if (ref.prefill) await this.#apply(connection, ref, action as Action, ref.prefill);
      else if (/^choose-\d+$/.test(action)) {
        const choice = task.decision!.choices[Number(action.slice(7))];
        await this.#apply(connection, ref, 'choose', choice.label + ' — ' + choice.effect);
      } else if (['choose-own', 'follow-up', 'answer', 'change-plan', 'request-changes', 'retry-note'].includes(action) && !(action === 'change-plan' && task.plan_stale)) {
        const project = await this.store.getProject(task.project);
        const prompt = action === 'answer' ? `${(task.questions ?? []).map((question, i) => `${i + 1}. ${telegramLine(question, 150)}`).join('\n')}\nReply with your answers.` : 'Send your note as a reply to this message.';
        const result = await this.#send(connection, html(`${taskSubject(task.id, project.name)}\n${prompt}`), ref.thread, { reply_markup: { force_reply: true, selective: true }, reply_parameters: { message_id: ref.message } }, '');
        await this.#updateRouting(state => state.messages.push({ ...ref, id: randomBytes(5).toString('hex'), message: result.message_id, note: action === 'choose-own' ? 'choose' : action === 'retry-note' ? 'retry' : action as Action, parent: ref.id }));
      } else await this.#apply(connection, ref, action as Action);
    }
    await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
  }
  #portalURL(path: string) { return `http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}${path}`; }
  #taskURL(id: string) { return this.#portalURL(`/t/${encodeURIComponent(id)}`); }
  async #apply(connection: Connection, ref: MessageRoute, action: Action, note?: string) {
    const result = await this.store.transition(ref.task!, action, note, { state: ref.state, event: ref.version }, action === 'choose' && note?.startsWith('Fix only the P1s') ? { block_only: 'P1' } : {});
    if (!result.ok) { await this.#send(connection, `<b>${html(result.error.message)}</b>`, ref.thread); return; }
    if (ref.card) {
      const parent = ref.parent && (await this.#routing()).messages.find(r => r.id === ref.parent);
      await this.#card(connection, ref.thread, await this.store.getTask(ref.task!), parent || ref);
      if (parent) await this.#closeRoute(ref);
    }
    // The saved transition listener edits the original notification and invalidates all its note prompts.
  }
  async #command(connection: Connection, message: any, command: string, args: string) {
    const project = await this.store.getProject(connection.project);
    if (command === 'help' || command === 'start') {
      await this.#send(connection, [`<b>Foreman${connection.is_forum && message.message_thread_id && connection.thread === message.message_thread_id ? ' for ' + html(project.name) : ''}. What you can send here:</b>`, ...COMMANDS.map(item => `• /${html(item.command)} — ${html(item.description)}`), 'To add a story to an open feature, put its branch before the description, for example /new feature/background-assets Add a loading indicator.', 'When a task needs you, the message has buttons to approve, accept or answer. A plain message that replies to one of those is sent as your note.'].join('\n'), message.message_thread_id);
      return;
    }
    if (command === 'task') {
      const task = await projectChatTask(this.store, project.id, args.trim() || undefined);
      const result = await this.#send(connection, `<b>Created: ${html(task.title)}</b>`, message.message_thread_id);
      await this.#updateRouting(state => state.messages.push({ id: randomBytes(5).toString('hex'), bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread: message.message_thread_id, project: project!.id, task: task.id, active: true }));
      return;
    }
    if (command === 'tickets') {
      const tickets = await this.#jira.tickets(project.id);
      if (!tickets.length) { await this.#send(connection, 'No open Jira tickets.', message.message_thread_id); return; }
      for (const ticket of tickets) {
        const id = randomBytes(5).toString('hex');
        const result = await this.#send(connection, `${connection.is_forum ? '' : '<b>' + html(project.name) + '</b>\n'}<b>${html(ticket.key)}: ${html(ticket.title)}</b>\n<i>${html(ticket.status)}</i>\n${html(ticket.url)}`, message.message_thread_id, { reply_markup: { inline_keyboard: [[{ text: 'Import', callback_data: `f:${id}:import` }]] } });
        await this.#updateRouting(state => state.messages.push({ id, bot: connection.bot, chat: connection.chat_id!, message: result.message_id, thread: message.message_thread_id, project: project!.id, ticket: ticket.key, active: true }));
      }
      return;
    }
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
  async #intake(candidates: Connection[], message: any, args: string, research: boolean) {
    const parsed = parseLane(args);
    const match = parsed.text.match(/^(feature\/[a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+|$)/);
    const feature = match?.[1];
    const { backlog, lane } = parsed;
    const text = match ? parsed.text.slice(match[0].length) : parsed.text;
    if (!text.trim()) throw new ForemanError('Describe the task after the command.');
    const projects = (await this.store.listProjects()).filter(p => candidates.some(c => c.project === p.id)).map(({ id, name }) => ({ id, name }));
    const inference = this.#infer(this.store, candidates[0].project, text, projects);
    const timeout = new AbortController();
    const result = await Promise.race([inference.catch(() => null), delay(20000, null, { signal: timeout.signal })]).finally(() => timeout.abort());
    const draft: Draft = { text, feature, backlog, lane, research: research || !lane && guessKind(text) === 'research', title: result?.title || fallbackTitle(text), questions: result?.questions ?? [],
      source: message.message_id, photo: message.photo, document: message.document, links: messageLinks(message) };
    const connection = candidates.length === 1 ? candidates[0] : candidates.find(c => c.project === result?.project);
    if (!connection) {
      const id = await this.#prompt(candidates[0], message.message_thread_id, 'Which project do you mean?', { choices: projects.map(p => p.id), draft }, projects.map((p, i) => [p.name, 'pick-' + i]));
      if (!result) void inference.then(late => withLock(this.store.root + '/telegram-choice/' + id, async () => {
        const route = (await this.#routing()).messages.find(r => r.id === id);
        if (route?.task) {
          const task = await this.store.getTask(route.task);
          await retitleLater(this.store, { ...task, title: draft.title }, inference);
        } else if (route?.active) await this.#updateRouting(state => {
          const pending = state.messages.find(r => r.id === id)?.draft;
          if (pending) { pending.title = late.title; pending.questions = late.questions; }
        });
      })).catch(() => {});

      return;
    }
    const task = await this.#finishDraft(connection, message.message_thread_id, draft);
    if (task && !result) void retitleLater(this.store, task, inference);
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
