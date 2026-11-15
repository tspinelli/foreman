import { decideProposal, getProposal, listProposals } from '../core/proposals.ts';
import type { Proposal } from '../core/proposals.ts';
import { projectChatTask } from '../worker/index.ts';
import { randomInt, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ForemanError, atomicWrite, withLock, transitionStamp, transition } from '../core/index.ts';
import type { ForemanStore, Task, TaskEvent, Action, State, Change } from '../core/index.ts';
import { textFile } from '../core/files.ts';
import { readSecrets, updateSecrets } from '../core/settings.ts';
import type { Secrets } from '../core/settings.ts';
import type { Jira } from './jira.ts';
import { limitedBytes } from './http.ts';
import type { Transport } from './http.ts';

type Connection = NonNullable<Secrets['telegram']>;
interface MessageRoute {
  id: string; chat: number; message: number; incoming?: boolean; thread?: number; project: string;
  proposal?: string; task?: string; chatMessage?: string; prefill?: string; state?: State; version?: string; note?: Action; parent?: string; ticket?: string; active: boolean;
}
interface Routing { messages: MessageRoute[]; notified: Record<string, string> }
const labels: Record<string, string> = { answer: 'Answer questions', approve: 'Approve plan', 'change-plan': 'Change the plan', accept: 'Accept', 'accept-anyway': 'Accept anyway', 'request-changes': 'Request changes', retry: 'Try again', 'retry-note': 'Try again with a note', 'more-budget': 'Give it more time', cancel: 'Cancel task', import: 'Import' };

export function telegramActions(task: Task): string[] {
  if (task.state === 'questions') return ['answer', 'change-plan', 'cancel'];
  if (task.state === 'plan-ready') return ['approve', 'change-plan'];
  if (task.state === 'ready') return ['accept', 'request-changes'];
  if (task.state === 'stuck') return [...(transition(task, 'accept-anyway').ok ? ['accept-anyway'] : []), ...(/budget|time|token/i.test(task.needs_you_reason) ? ['more-budget'] : []), 'retry', 'retry-note', 'cancel'];
  return [];
}
export class Telegram {
  store: ForemanStore;
  #jira: Jira;
  #fetch: Transport;
  #running = false;
  #controller = new AbortController();
  #loop?: Promise<void>;
  #pending: Promise<void> = Promise.resolve();
  constructor(store: ForemanStore, jira: Jira, options: { fetch?: Transport } = {}) { this.store = store; this.#jira = jira; this.#fetch = options.fetch ?? globalThis.fetch; }
  async #call(token: string, method: string, body: any = {}, signal?: AbortSignal): Promise<any> {
    try {
      const response = await this.#fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(12000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const result = await response.json() as any;
      if (!result.ok) throw new Error(); return result.result;
    } catch { throw new ForemanError('Telegram could not complete the request.'); }
  }
  async #routing(): Promise<Routing> { return JSON.parse(await textFile(await this.store.path('telegram-state.json'), '{"messages":[],"notified":{}}')); }
  async #updateRouting(update: (state: Routing) => void) {
    const path = await this.store.path('telegram-state.json');
    return withLock(path, async () => { const state = await this.#routing(); update(state); state.messages = state.messages.slice(-2000); await atomicWrite(path, JSON.stringify(state, null, 2) + '\n'); return state; });
  }
  async #restartPolling() {
    this.#controller.abort(); await this.#loop;
    this.#controller = new AbortController(); if (this.#running) this.#loop = this.#poll(this.#controller.signal);
  }
  async connect(input: any) {
    if (typeof input?.token !== 'string' || !input.token.trim() || /\s|\//.test(input.token)) throw new ForemanError("Telegram didn't accept that: check the bot token.");
    let bot: any;
    try { bot = await this.#call(input.token, 'getMe'); if (!bot?.username) throw new Error(); }
    catch { throw new ForemanError("Telegram didn't accept that: check the bot token."); }
    this.#controller.abort(); await this.#loop; await this.#pending;
    const previous = (await readSecrets(this.store)).telegram;
    const pairing_code = String(randomInt(100000, 1000000));
    // Discard pre-connection updates so an old message cannot accidentally pair a reset connection.
    let offset = previous?.token === input.token ? previous.offset ?? 0 : 0;
    try { const old = await this.#call(input.token, 'getUpdates', { offset: -1, timeout: 0 }); offset = Math.max(offset, old.length ? old.at(-1).update_id + 1 : 0); } catch { /* Polling will retry; getMe already verified the token. */ }
    await updateSecrets(this.store, secrets => { secrets.telegram = { token: input.token, bot_username: bot.username, pairing_code, topics: {}, offset }; });
    await this.#updateRouting(state => { state.messages = []; state.notified = {}; });
    await this.#restartPolling();
    return { configured: false, bot_username: bot.username, pairing_code };
  }
  async disconnect() {
    this.#controller.abort(); await this.#loop; await this.#pending;
    await updateSecrets(this.store, secrets => { delete secrets.telegram; });
    await this.#updateRouting(state => { state.messages = []; state.notified = {}; });
    await this.#restartPolling(); return { configured: false };
  }
  start() {
    if (this.#running) return;
    this.#running = true; this.store.changes.on('transition', this.#changed); this.store.changes.on('change', this.#chatChanged); this.store.changes.on('proposal', this.#proposalChanged);
    this.#controller = new AbortController(); this.#loop = this.#poll(this.#controller.signal);
    this.#enqueue(async () => { for (const task of await this.store.listTasks()) if (task.needs_you) await this.#notify(task); for (const project of await this.store.listProjects()) for (const proposal of await listProposals(this.store, project.id)) if (proposal.status === 'open') await this.#notifyProposal(proposal); });
  }
  async stop() { this.#running = false; this.store.changes.off('transition', this.#changed); this.store.changes.off('change', this.#chatChanged); this.store.changes.off('proposal', this.#proposalChanged); this.#controller.abort(); await this.#loop; await this.#pending; }
  idle() { return this.#pending; }
  #enqueue(work: () => Promise<void>, task?: Task) {
    this.#pending = this.#pending.then(work).catch(async () => {
      if (task) await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'telegram-error', text: "Couldn't update Telegram: the bot connection was unavailable.", data: {} }).catch(() => {});
    });
  }
  #changed = (task: Task, event: TaskEvent) => {
    this.#enqueue(async () => {
      if (event.data.from === event.data.to) return;
      const connection = (await readSecrets(this.store)).telegram;
      if (!connection?.owner_id || !connection.chat_id) return;
      const events = await this.store.readEvents(task.id);
      const index = events.findLastIndex(saved => saved.t === event.t && saved.type === event.type && saved.data.to === event.data.to);
      const previousVersion = transitionStamp(events.slice(0, index));
      const previous = (await this.#routing()).messages.filter(ref => ref.task === task.id && ref.active && !ref.incoming && ref.state === event.data.from && ref.version === previousVersion);
      const action = event.data.to === 'cancelled' ? 'cancel' : event.data.from === 'questions' ? 'answer' : event.data.from === 'plan-ready' ? event.data.to === 'queued' ? 'approve' : 'change-plan' : event.data.from === 'ready' ? event.data.to === 'landing' ? 'accept' : 'request-changes' : event.text.startsWith('Accepted with') ? 'accept-anyway' : event.text.startsWith('Added more') ? 'more-budget' : 'retry';
      for (const ref of previous) if (!ref.note && telegramActions({ ...task, state: ref.state! }).length) {
        try { await this.#editChoice(connection, ref, task.title, labels[action] ?? event.text); }
        catch { /* Deleted/old messages must not suppress the next needs-you notification. */ }
      }
      if (previous.length) await this.#updateRouting(state => { for (const ref of state.messages) if (previous.some(old => old.id === ref.id)) ref.active = false; });
      if (task.needs_you || task.state === 'done') await this.#notify(task, `${event.t}:${index}`);
    }, task);
  };
  #proposalChanged = (proposal: Proposal) => this.#enqueue(async () => {
    if (proposal.status === 'open') return this.#notifyProposal(proposal);
    const connection = (await readSecrets(this.store)).telegram;
    if (!connection?.owner_id || !connection.chat_id) return;
    const refs = (await this.#routing()).messages.filter(r => r.proposal === proposal.id && r.active);
    for (const ref of refs) {
      await this.#editChoice(connection, ref, proposal.title, proposal.status === 'rejected' ? 'Rejected' : 'Approved');
      await this.#updateRouting(state => { const current = state.messages.find(r => r.id === ref.id); if (current) current.active = false; });
    }
  });
  async #notifyProposal(proposal: Proposal) {
    const connection = (await readSecrets(this.store)).telegram;
    if (!connection?.owner_id || !connection.chat_id || (await getProposal(this.store, proposal.id)).status !== 'open') return;
    if ((await this.#routing()).notified['proposal:' + proposal.id]) return;
    const project = await this.store.getProject(proposal.project), thread = await this.#topic(connection, project.id), id = randomBytes(5).toString('hex');
    const text = `${connection.is_forum ? '' : project.name + '\n'}Proposal: ${proposal.title}\n${proposal.why}\n\n${proposal.path}\nBefore:\n${(proposal.before ?? '(new file)').slice(0, 900)}\nAfter:\n${(proposal.after ?? '(remove or promote)').slice(0, 1400)}`;
    const result = await this.#send(connection, text, thread, { reply_markup: { inline_keyboard: [[{ text: 'Approve', callback_data: `f:${id}:approve` }, { text: 'Reject', callback_data: `f:${id}:reject` }]] } });
    await this.#updateRouting(state => { state.notified['proposal:' + proposal.id] = 'open'; state.messages.push({ id, chat: connection.chat_id!, message: result.message_id, thread, project: proposal.project, proposal: proposal.id, active: true }); });
  }
  #chatChanged = (change: Change) => {
    if (!change.chat || change.chat.message.role !== 'agent' && change.chat.message.state !== 'waiting') return;
    const { scope, id, message } = change.chat;
    this.#enqueue(async () => {
      const connection = (await readSecrets(this.store)).telegram;
      if (!connection?.owner_id || !connection.chat_id) return;
      const ref = (await this.#routing()).messages.findLast(ref => ref.chatMessage === (message.reply_to ?? message.id));
      if (!ref) return;
      const task = scope === 'task' ? await this.store.getTask(id) : undefined;
      const routeId = randomBytes(5).toString('hex');
      const action = message.suggest_action;
      const result = await this.#send(connection, message.state === 'waiting' ? message.waiting_reason ?? 'Waiting to answer.' : message.text, ref.thread, {
        reply_parameters: { message_id: ref.message },
        ...(action ? { reply_markup: { inline_keyboard: [[{ text: labels[action], callback_data: `f:${routeId}:${action}` }]] } } : {}),
      });
      if (message.role === 'agent') {
        const ownerText = task ? (await this.store.readChat(scope, id)).find(m => m.id === message.reply_to)?.text : undefined;
        const version = task ? transitionStamp(await this.store.readEvents(id)) : undefined;
        await this.#updateRouting(state => state.messages.push({ ...ref, id: routeId, message: result.message_id, incoming: false, chatMessage: undefined, task: task?.id, state: task?.state, version, active: true, prefill: action ? ownerText : undefined }));
      }
    });
  };
  async #editChoice(connection: Connection, ref: MessageRoute, title: string, choice: string) {
    await this.#call(connection.token, 'editMessageText', { chat_id: ref.chat, message_id: ref.message, text: `${title}\nChosen: ${choice}`, reply_markup: { inline_keyboard: [] } });
  }
  async #topic(connection: Connection, project: string): Promise<number | undefined> {
    if (!connection.is_forum) return undefined;
    return withLock(this.store.root + '/telegram-topic/' + project, async () => {
      const latest = (await readSecrets(this.store)).telegram;
      if (!latest || latest.token !== connection.token) throw new Error('Connection changed.');
      if (latest.topics[project]) return latest.topics[project];
      const result = await this.#call(connection.token, 'createForumTopic', { chat_id: connection.chat_id, name: (await this.store.getProject(project)).name.slice(0, 128) });
      await updateSecrets(this.store, secrets => { if (secrets.telegram?.token === connection.token) secrets.telegram.topics[project] = result.message_thread_id; });
      return result.message_thread_id;
    });
  }
  async #send(connection: Connection, text: string, thread?: number, extra: any = {}) {
    return this.#call(connection.token, 'sendMessage', { chat_id: connection.chat_id, ...(thread ? { message_thread_id: thread } : {}), text: text.slice(0, 4000), ...extra });
  }
  async #notify(task: Task, expectedVersion?: string) {
    const connection = (await readSecrets(this.store)).telegram;
    if (!connection?.owner_id || !connection.chat_id) return;
    const current = await this.store.getTask(task.id); if (current.state !== task.state) return;
    const version = transitionStamp(await this.store.readEvents(task.id));
    if (expectedVersion && version !== expectedVersion) return;
    task = current;
    if ((await this.#routing()).notified[task.id] === version) return;
    const project = await this.store.getProject(task.project), thread = await this.#topic(connection, project.id);
    const id = randomBytes(5).toString('hex');
    const prefix = connection.is_forum ? '' : project.name + '\n';
    const readyText = task.check_steps?.length ? `${task.result.split('\n\nHow to check it:')[0].slice(0, 1000)}\n\nHow to check it:\n${task.check_steps.map((step, i) => `${i + 1}. ${step}`).join('\n')}`.slice(0, 3500) : task.result.slice(0, 3000);
    const text = task.state === 'done' ? `${prefix}Done: ${task.title}` : `${prefix}${task.title}\n${task.needs_you_reason}\n\n${task.state === 'questions' ? (task.questions ?? []).map((question, i) => `${i + 1}. ${question}`).join('\n') + '\n\nTap Answer questions, then reply with your answers.' : task.state === 'plan-ready' ? 'Plan:\n' + (task.plan || 'Open Foreman to review the plan.').slice(0, 3000) : task.state === 'ready' ? readyText : ''}`.trimEnd();
    const keys = telegramActions(task);
    const result = await this.#send(connection, text, thread, keys.length ? { reply_markup: { inline_keyboard: keys.map(key => [{ text: labels[key], callback_data: `f:${id}:${key}` }]) } } : {});
    await this.#updateRouting(state => { state.notified[task.id] = version; state.messages.push({ id, chat: connection.chat_id!, message: result.message_id, thread, project: task.project, task: task.id, state: task.state, version, active: keys.length > 0 }); });
  }
  async #poll(signal: AbortSignal) {
    let backoff = 1000;
    while (this.#running && !signal.aborted) {
      try {
        const connection = (await readSecrets(this.store)).telegram;
        if (!connection) { await delay(1000, undefined, { signal, ref: false }); continue; }
        const updates = await this.#call(connection.token, 'getUpdates', { offset: connection.offset ?? 0, timeout: 30, allowed_updates: ['message', 'callback_query'] }, signal);
        if (signal.aborted) break;
        for (const update of updates) {
          if (signal.aborted) break;
          const latest = (await readSecrets(this.store)).telegram;
          if (!latest || latest.token !== connection.token) break;
          if (update.update_id < (latest.offset ?? 0)) continue;
          try { await this.#processUpdate(latest, update); }
          catch { /* Ignore malformed updates and transient command failures; polling must stay alive. */ }
          await updateSecrets(this.store, secrets => { if (secrets.telegram?.token === connection.token) secrets.telegram.offset = update.update_id + 1; });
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
  async #processUpdate(connection: Connection, update: any) {
    const message = update.message, callback = update.callback_query;
    if (!connection.owner_id) {
      const match = (message?.text ?? '').match(/^\/pair(?:@\w+)?\s+(\d{6})\s*$/);
      if (!match || match[1] !== connection.pairing_code || !message.from?.id || message.from.is_bot) return;
      const paired = await withLock(this.store.root + '/telegram-pair', async () => {
        const latest = (await readSecrets(this.store)).telegram;
        if (!latest || latest.token !== connection.token || latest.owner_id || latest.pairing_code !== match[1]) return undefined;
        let chat = message.chat;
        try { chat = { ...chat, ...await this.#call(connection.token, 'getChat', { chat_id: message.chat.id }) }; } catch { /* Message chat metadata still routes private chats. */ }
        let claimed = false;
        const secrets = await updateSecrets(this.store, secrets => {
          const bot = secrets.telegram;
          if (!bot || bot.token !== connection.token || bot.owner_id || bot.pairing_code !== match[1]) return;
          claimed = true; bot.owner_id = message.from.id; bot.chat_id = message.chat.id; bot.chat_title = chat.title ?? chat.first_name ?? 'Private chat'; bot.is_forum = Boolean(chat.is_forum); delete bot.pairing_code;
        });
        return claimed ? secrets.telegram : undefined;
      });
      if (paired) { await this.#send(paired, 'Paired.'); this.#enqueue(async () => { for (const task of await this.store.listTasks()) if (task.needs_you) await this.#notify(task); for (const project of await this.store.listProjects()) for (const proposal of await listProposals(this.store, project.id)) if (proposal.status === 'open') await this.#notifyProposal(proposal); }); }
      return;
    }
    const sender = callback?.from ?? message?.from;
    const chat = callback?.message?.chat ?? message?.chat;
    if (sender?.id !== connection.owner_id || chat?.id !== connection.chat_id) return;
    if (callback) {
      try { await this.#callback(connection, callback); }
      catch { await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'Could not complete that action. Try again shortly.' }); }
      return;
    }
    if (!message) return;
    const text = (message.text || message.caption || '').trim();
    const reply = (await this.#routing()).messages.find(ref => ref.chat === chat.id && ref.message === message.reply_to_message?.message_id);
    if (reply?.task && message.photo?.length) await this.#photo(connection, message, reply.task);
    const command = text.match(/^\/(new|status|tickets|task)(?:@\w+)?(?:\s+([\s\S]*))?$/);
    if (command) {
      try { await this.#command(connection, message, command[1], command[2] ?? ''); }
      catch (error) { await this.#send(connection, error instanceof ForemanError ? error.message : 'Could not complete that command. Try again shortly.', message.message_thread_id); }
      return;
    }
    if (!text || text.startsWith('/')) return;
    if (reply?.task) {
      try {
        if (reply.note && reply.active) await this.#apply(connection, reply, reply.note, text);
        else if (!reply.note) {
          const sent = await this.store.sendChat('task', reply.task, text);
          await this.#updateRouting(state => state.messages.push({ ...reply, id: randomBytes(5).toString('hex'), message: message.message_id, incoming: true, note: undefined, chatMessage: sent.message.id, active: true }));
        }
      } catch (error) { await this.#send(connection, error instanceof ForemanError ? error.message : 'Could not send that message.', message.message_thread_id); }
    } else if (!message.reply_to_message && connection.is_forum) {
      const project = Object.entries(connection.topics).find(([, thread]) => thread === message.message_thread_id)?.[0];
      if (project) {
        const sent = await this.store.sendChat('project', project, text);
        await this.#updateRouting(state => state.messages.push({ id: randomBytes(5).toString('hex'), chat: connection.chat_id!, message: message.message_id, thread: message.message_thread_id, project, chatMessage: sent.message.id, incoming: true, active: true }));
      }
    }
  }

  async #callback(connection: Connection, callback: any) {
    const match = callback.data?.match(/^f:([a-f0-9]+):([a-z-]+)$/); if (!match) return;
    const ref = (await this.#routing()).messages.find(ref => ref.id === match[1] && ref.chat === callback.message.chat.id && ref.message === callback.message.message_id);
    if (!ref?.active) { await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'That action is no longer available.' }); return; }
    const action = match[2];
    if (ref.proposal) {
      if (!['approve', 'reject'].includes(action)) return;
      await decideProposal(this.store, ref.proposal, action === 'approve');
    } else if (action === 'import' && ref.ticket) {
      const task = await this.#jira.importTicket(ref.project, ref.ticket);
      await this.#call(connection.token, 'editMessageText', { chat_id: ref.chat, message_id: ref.message, text: `Imported: ${task.title}`, reply_markup: { inline_keyboard: [] } });
      await this.#updateRouting(state => { const route = state.messages.find(r => r.id === ref.id)!; route.task = task.id; route.state = task.state; route.active = false; });
    } else if (ref.task) {
      const task = await this.store.getTask(ref.task), version = transitionStamp(await this.store.readEvents(ref.task));
      if (task.state !== ref.state || version !== ref.version || !telegramActions(task).includes(action)) {
        await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id, text: 'That action is no longer available.' }); return;
      }
      if (ref.prefill) await this.#apply(connection, ref, action as Action, ref.prefill);
      else if (['answer', 'change-plan', 'request-changes', 'retry-note'].includes(action)) {
        const result = await this.#send(connection, 'Send your note as a reply to this message.', ref.thread, { reply_markup: { force_reply: true, selective: true }, reply_parameters: { message_id: ref.message } });
        await this.#updateRouting(state => state.messages.push({ ...ref, id: randomBytes(5).toString('hex'), message: result.message_id, note: action === 'retry-note' ? 'retry' : action as Action, parent: ref.id }));
      } else await this.#apply(connection, ref, action as Action);
    }
    await this.#call(connection.token, 'answerCallbackQuery', { callback_query_id: callback.id });
  }
  async #apply(connection: Connection, ref: MessageRoute, action: Action, note?: string) {
    const result = await this.store.transition(ref.task!, action, note, { state: ref.state, event: ref.version });
    if (!result.ok) { await this.#send(connection, result.error.message, ref.thread); return; }
    // The saved transition listener edits the original notification and invalidates all its note prompts.
  }
  async #command(connection: Connection, message: any, command: string, args: string) {
    const projects = await this.store.listProjects();
    let project = connection.is_forum ? projects.find(p => connection.topics[p.id] === message.message_thread_id) : undefined;
    if (command === 'status') {
      const tasks = await this.store.listTasks(project?.id);
      const list = (states: string[]) => tasks.filter(task => states.includes(task.state)).slice(0, 25).map(task => `• ${task.title} — ${task.needs_you_reason || task.state}`).join('\n') || 'None.';
      await this.#send(connection, `Needs you\n${list(['questions', 'plan-ready', 'ready', 'stuck'])}\n\nWorking now\n${list(['planning', 'queued', 'running', 'checking', 'landing'])}`, message.message_thread_id); return;
    }
    if (!connection.is_forum) {
      const selector = command === 'new' ? args.includes(':') ? args.slice(0, args.indexOf(':')).trim() : '' : args.trim();
      project = projects.find(p => p.id === selector || p.name.toLowerCase() === selector.toLowerCase());
      if (command === 'new' && args.includes(':')) args = args.slice(args.indexOf(':') + 1).trim();
    }
    if (!project) throw new ForemanError(connection.is_forum ? 'Use this command in a project topic. Foreman creates topics when a task needs you.' : 'Name the project: /new project: title, or /tickets project.');
    if (command === 'task') {
      const task = await projectChatTask(this.store, project.id, connection.is_forum ? args.trim() || undefined : undefined);
      const result = await this.#send(connection, `Created: ${task.title}`, message.message_thread_id);
      await this.#updateRouting(state => state.messages.push({ id: randomBytes(5).toString('hex'), chat: connection.chat_id!, message: result.message_id, thread: message.message_thread_id, project: project!.id, task: task.id, active: true }));
      return;
    }
    if (command === 'tickets') {
      const tickets = await this.#jira.tickets(project.id);
      if (!tickets.length) { await this.#send(connection, 'No open Jira tickets.', message.message_thread_id); return; }
      for (const ticket of tickets) {
        const id = randomBytes(5).toString('hex');
        const result = await this.#send(connection, `${connection.is_forum ? '' : project.name + '\n'}${ticket.key}: ${ticket.title}\n${ticket.status}\n${ticket.url}`, message.message_thread_id, { reply_markup: { inline_keyboard: [[{ text: 'Import', callback_data: `f:${id}:import` }]] } });
        await this.#updateRouting(state => state.messages.push({ id, chat: connection.chat_id!, message: result.message_id, thread: message.message_thread_id, project: project!.id, ticket: ticket.key, active: true }));
      }
      return;
    }
    const [title, ...lines] = args.split('\n');
    if (!title.trim()) throw new ForemanError('Add a title after /new.');
    const task = await this.store.createTask(project.id, { title, request: lines.join('\n').trim() || title });
    if (message.photo?.length) await this.#photo(connection, message, task.id);
    const result = await this.#send(connection, `${connection.is_forum ? '' : project.name + '\n'}Created: ${task.title}`, message.message_thread_id);
    await this.#updateRouting(state => {
      const route = { chat: connection.chat_id!, thread: message.message_thread_id, project: project!.id, task: task.id, state: task.state, version: 'created', active: true };
      state.messages.push({ ...route, id: randomBytes(5).toString('hex'), message: result.message_id }, { ...route, id: randomBytes(5).toString('hex'), message: message.message_id, incoming: true });
    });
  }
  async #photo(connection: Connection, message: any, taskId: string) {
    try {
      const photo = message.photo.at(-1); if (photo.file_size > 15 * 1024 * 1024) throw new Error();
      const file = await this.#call(connection.token, 'getFile', { file_id: photo.file_id });
      if (!file.file_path || file.file_size > 15 * 1024 * 1024 || !/^[\w./-]+$/.test(file.file_path) || file.file_path.split('/').includes('..')) throw new Error();
      const response = await this.#fetch(`https://api.telegram.org/file/bot${connection.token}/${file.file_path}`, { signal: AbortSignal.timeout(30000), redirect: 'error' });
      const bytes = await limitedBytes(response, 15 * 1024 * 1024);
      const name = 'telegram-' + String(photo.file_unique_id ?? message.message_id).replace(/[^\w-]/g, '_').slice(0, 100) + '.jpg';
      await this.store.writeAttachment(taskId, { name, base64: bytes.toString('base64') }, 15 * 1024 * 1024);
    } catch { await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'telegram-photo', text: 'Could not download a Telegram photo; it was unavailable or larger than 15 MB.', data: {} }); }
  }
}
