import { randomUUID } from 'node:crypto';
import type { ChatMessage, ForemanStore, Project, Settings, Task } from '../core/index.ts';
import { buildBlockerKind } from './build-queue.ts';
import { firstLine } from './landing.ts';
import { typicalCheckMinutes } from './overlap.ts';

type Scope = 'task' | 'project';

export function readsCurrentCheckout(message: ChatMessage) {
  // Keep ambiguous requests, attachments, and requests to make changes on the copy path.
  if (message.attachments?.length || /\b(?:please|(?:can|could|would|will) you|I (?:want|need) you|and then)\b/i.test(message.text)) return false;
  return /^(?:what|how|where|why|which|when|who)\b/i.test(message.text) || /\b(?:don['’]t\s+build|ideate|report\s+back)\b/i.test(message.text);
}

export function copyWait(project: Project, settings: Settings, reason?: string, holder?: string) {
  if (reason && !holder) return reason;
  const kind = buildBlockerKind({ kind: 'prepare', project: project.id, resource: 'prepare:' + project.id, capacity: settings.heavy_at_once }, holder);
  if (kind === 'task-check' || kind === 'landing-check' || kind === 'landing-batch') {
    return `Waiting for a test run to finish (usually about ${typicalCheckMinutes} minutes).`;
  }
  return reason ?? 'Getting the code ready.';
}

export function chatStatus(store: ForemanStore, scope: Scope, id: string, message: ChatMessage) {
  let previous = message.waiting_reason;
  return async (reason: string) => {
    if (previous === reason) return;
    await store.saveChat(scope, id, { ...message, state: 'waiting', waiting_reason: reason });
    previous = reason;
  };
}

interface ChatHost {
  store: ForemanStore;
  paused: boolean;
  active: ReadonlyMap<string, { chatId?: string; turnInterrupt?: AbortController }>;
  chats: Map<string, { controller: AbortController; promise: Promise<void>; messageId: string }>;
  recovering: ReadonlySet<string>;
  ending: ReadonlySet<string>;
  recovered: Set<string>;
  recover(id: string): Promise<boolean>;
  turn(scope: Scope, id: string, message: ChatMessage, signal: AbortSignal): Promise<void>;
  providerMissing(error: unknown): error is Error;
  wake(): void;
}

export async function pumpChats(host: ChatHost, tasks: Task[]) {
  const { store, chats } = host;
  const scopes: { scope: Scope; id: string; task?: Task }[] = tasks.map(task => ({ scope: 'task', id: task.id, task }));
  for (const project of await store.listProjects()) scopes.push({ scope: 'project', id: project.id });
  for (const { scope, id, task } of scopes) {
    const key = `${scope}:${id}`;
    if (scope === 'project' && host.ending.has(id)) continue;
    const ctx = scope === 'task' ? host.active.get(id) : undefined;
    const turn = chats.get(key);
    const pending = (await store.readChat(scope, id)).filter(m => m.role === 'you' && m.id !== ctx?.chatId && ['sent', 'waiting'].includes(m.state));
    const reason = turn ? 'Waiting for the previous reply in this conversation.' : host.paused ? 'Waiting for the worker to resume.' :
      scope === 'task' && host.recovering.has(id) ? 'Waiting for the previous task process to stop.' : undefined;
    if (reason) {
      for (const message of pending) {
        if (message.id !== turn?.messageId) await chatStatus(store, scope, id, message)(reason);
      }
      continue;
    }
    const [message, ...later] = pending;
    if (!message) continue;
    for (const queued of later) await chatStatus(store, scope, id, queued)('Waiting for the previous reply in this conversation.');
    if (scope === 'project' && !host.recovered.has(id)) {
      if (!await host.recover(id)) {
        await chatStatus(store, scope, id, message)('Waiting for the previous chat process to stop.');
        continue;
      }
      host.recovered.add(id);
    }
    if (scope === 'task' && ctx) {
      await chatStatus(store, scope, id, message)(ctx.turnInterrupt ? 'Answering now.' : 'Waiting for the current task step to finish.');
      ctx.turnInterrupt?.abort();
      continue;
    }
    if (task && ['inbox', 'queued'].includes(task.state)) {
      await store.updateTask(id, latest => ({ ...latest, owner_notes: [latest.owner_notes, message.text].filter(Boolean).join('\n\n') }));
      await store.saveChat(scope, id, { ...message, state: 'answered', waiting_reason: undefined }); continue;
    }
    if (task && ['planning', 'running', 'checking'].includes(task.state)) {
      await chatStatus(store, scope, id, message)('Waiting for the current task step to finish.');
      continue;
    }
    if (task && ['done', 'cancelled', 'landing'].includes(task.state)) { await store.saveChat(scope, id, { ...message, state: 'failed', waiting_reason: 'This task has ended.' }); continue; }
    const controller = new AbortController();
    const promise = host.turn(scope, id, message, controller.signal).catch(async error => {
      if (controller.signal.aborted) return;
      if (host.providerMissing(error)) {
        await chatStatus(store, scope, id, message)(error.message);
        return;
      }
      await store.saveChat(scope, id, { ...message, state: 'failed' });
      await store.saveChat(scope, id, { id: randomUUID(), t: new Date().toISOString(), role: 'agent', text: `Could not answer: ${firstLine(error)}.`, state: 'failed', reply_to: message.id });
    }).finally(() => { chats.delete(key); host.wake(); });
    chats.set(key, { controller, promise, messageId: message.id });
  }
}
