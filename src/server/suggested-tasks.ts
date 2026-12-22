import { createHash } from 'node:crypto';
import { withLock } from '../core/files.ts';
import { featuresFor, featureFinish } from '../core/features.ts';
import { formatFindings, reviewRounds } from '../core/review-rounds.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type ChatMessage, type Task } from '../core/types.ts';
import { fallbackTitle } from '../worker/intake.ts';
import { createFeature } from './features.ts';

type Scope = 'task' | 'project';
type SourceKind = 'research' | 'review' | 'chat' | 'options';
type Mode = 'ordered' | 'parallel' | 'backlog';
type Suggestion = {
  index: number; title: string; request: string; alternative?: boolean;
  order_reason?: string; feature_name?: string; suggestion_note?: string; size?: Task['size']; finding?: number;
  evidence?: { title: string; detail: string };
  kind?: 'research'; project?: string; reason?: string; after?: number[]; done?: string;
};
type Source = {
  project: string; key: string; rows: Suggestion[]; task?: Task; message?: ChatMessage;
  feature_name?: string; suggestion_note?: string; review?: boolean; research?: boolean;
};

export function selectionAfter(mode: string, previous: string | undefined, after: string[]) {
  return mode === 'ordered' && previous ? [...new Set([...after, previous])] : after;
}

export async function selectionFeature(store: ForemanStore, project: string, input: { feature?: unknown; new_feature?: unknown }) {
  if (input.feature !== undefined && (typeof input.feature !== 'string' || input.new_feature !== undefined)) throw new ForemanError('Choose one place for the tasks to land.');
  if (input.new_feature !== undefined) return (await createFeature(store, await store.getProject(project), input.new_feature)).branch;
  if (input.feature) return store.openFeature(project, input.feature);
}

async function sourceFor(store: ForemanStore, scope: Scope, id: string, kind: SourceKind, key: string): Promise<Source> {
  const task = scope === 'task' ? await store.getTask(id) : undefined;
  const project = task?.project ?? id;
  if (kind === 'chat') {
    const message = (await store.readChat(scope, id)).find(m => m.id === key && m.role === 'agent');
    if (!message) throw new ForemanError('Open the agent reply with these suggestions.', 404);
    const rows = (message.suggestions ?? []).flatMap<Suggestion>((s, index) =>
      s.type === 'task' || s.type === 'research' ? [{ ...s, index, kind: s.type === 'research' ? 'research' : undefined }] : []);
    return { project, task, message, rows, key: `chat:${scope}:${id}:${key}`, feature_name: rows.find(s => s.feature_name)?.feature_name, suggestion_note: rows.find(s => s.suggestion_note)?.suggestion_note };
  }
  if (kind === 'research' && task?.kind === 'research' && task.research?.report && task.research.note && ['ready', 'done'].includes(task.state)) {
    const { report, note } = task.research;
    const revision = createHash('sha256').update(JSON.stringify([note, report])).digest('hex');
    return { project, task, research: true, key: `research:${id}:${revision}`,
      feature_name: report.feature_name, suggestion_note: report.suggestion_note, rows: report.proposals.map((p, index) => {
        const { title, detail } = report.findings[p.finding - 1];
        return { ...p, index, evidence: { title, detail } };
      }) };
  }
  if (kind === 'options' && task?.options?.length) return {
    project, task, key: `options:${id}`,
    rows: task.options.map(({ task: done, ...option }, index) => ({ ...option, index, done, alternative: true })),
  };
  if (kind === 'review' && task) {
    const match = /^(review|security)-(\d+)$/.exec(key);
    const round = match && reviewRounds(await store.readEvents(id), match[1]).find(r => r.round === Number(match[2]));
    if (round) return { project, task, feature_name: round.notes.find(n => n.feature_name)?.feature_name,
      suggestion_note: round.notes.find(n => n.suggestion_note)?.suggestion_note, key: `review:${id}:${key}`, review: true,
      rows: round.notes.map((n, index) => ({
        index, title: n.text, request: formatFindings([n]), alternative: n.alternative, order_reason: n.order_reason,
      })) };
  }
  throw new ForemanError('Open the completed report or review with these suggestions.', 404);
}

async function receipts(store: ForemanStore, source: Source) {
  const tasks = source.key.startsWith('options:') ? []
    : await store.listTaskSummaries(await destination(store, source), t => ({ ...t }));
  const tracked = tasks.filter(t => t.suggested_from?.source === source.key);
  return Promise.all(source.rows.map(async row => {
    const task = tracked.find(t => t.suggested_from!.index === row.index)
      ?? (row.done && row.done !== 'Done' ? await store.getTask(row.done).catch(() => undefined) : undefined)
      ?? (source.research ? tasks.find(t => source.task!.research?.created?.includes(t.id) && !t.suggested_from
        && t.title === row.title && t.request.startsWith(row.request + '\n\nFrom research:')) : undefined)
      ?? (source.review ? tasks.find(t => t.project === source.project && !t.suggested_from && t.after?.includes(source.task!.id)
        && t.title === reviewTitle(source, row) && t.request === row.request && t.state !== 'cancelled') : undefined);
    return { ...row, task };
  }));
}

function reviewTitle(source: Source, row: Suggestion) {
  return `Review follow-up for ${source.task!.id}: ${row.title.slice(0, 80)}`;
}

function unfinishedSelection(rows: Awaited<ReturnType<typeof receipts>>): { indexes: number[]; mode: Mode; feature?: string; new_feature?: string } | undefined {
  for (const row of rows) {
    const receipt = row.task?.suggested_from;
    if (!receipt?.position) continue;
    const [indexes, mode, feature, newFeature] = JSON.parse(receipt.selection) as [number[], Mode, string | null, string | null];
    if (indexes.some(index => {
      const task = rows.find(candidate => candidate.index === index)?.task;
      return !task || mode !== 'backlog' && task.backlog && !task.suggested_from?.released && ['inbox', 'queued'].includes(task.state);
    })) return { indexes, mode, ...(newFeature !== null ? { new_feature: newFeature } : feature !== null ? { feature } : {}) };
  }
}

function receiptView(task: Task) {
  return { id: task.id, state: task.state, kind: task.kind, backlog: task.backlog, after: task.after,
    unlanded: task.unlanded, position: task.suggested_from?.position, total: task.suggested_from?.total };
}

export async function suggestedTasks(store: ForemanStore, scope: Scope, id: string, kind: SourceKind, key: string, input?: any) {
  if (input === undefined) {
    const source = await sourceFor(store, scope, id, kind, key);
    const featureProject = await destination(store, source);
    const canBatch = source.rows.filter(row => !row.alternative).length >= 2;
    const [rows, features] = await Promise.all([receipts(store, source), canBatch ? featuresFor(store, featureProject) : []]);
    const tasks = features.length ? await store.listTasks(featureProject) : [];
    return { rows: rows.map(({ task, ...row }) => ({ ...row, task: task && receiptView(task) })),
      revision: source.key, pending: unfinishedSelection(rows), suggestion_note: source.suggestion_note, feature_name: [source.feature_name, source.rows.find(row => !row.alternative)?.title, 'Suggested work']
        .find(name => name && /[a-z0-9]/i.test(name) && !/[\x00-\x1f\x7f]/.test(name))?.slice(0, 100),
      project: featureProject, source_project: source.project, features: features.filter(f => f.state === 'open' && !featureFinish(tasks, f.branch)).map(({ branch, name }) => ({ branch, name })) };
  }

  if (kind === 'options') throw new ForemanError('Make one alternative at a time.', 405);
  const lock = kind === 'chat' ? await store.chatPath(scope, id, 'chat-suggestions') : `suggested-tasks:${id}:${kind}`;
  return withLock(lock, async () => {
    const source = await sourceFor(store, scope, id, kind, key);
    const rows = await receipts(store, source);
    const indexes = input?.indexes;
    if (input?.revision !== undefined && input.revision !== source.key) throw new ForemanError('These suggestions changed. Reopen them to see the latest list.', 409);
    if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length ||
        indexes.some(index => !Number.isInteger(index) || !rows.some(row => row.index === index))) {
      throw new ForemanError('Choose suggestions from this list.');
    }
    const selected = indexes.map(index => rows.find(row => row.index === index)!);
    const batch = selected.length > 1;
    const mode: Mode = input.mode ?? 'backlog';
    if (!['ordered', 'parallel', 'backlog'].includes(mode)) throw new ForemanError('Choose when these tasks should run.');
    if (batch && (selected.some(row => row.alternative) || rows.some(row => !row.alternative && !row.task && !indexes.includes(row.index)))) {
      throw new ForemanError('Make all available tasks together, or make an alternative on its own.');
    }
    const project = batch ? await destination(store, source) : source.project;
    const signature = JSON.stringify([indexes, mode, input.feature ?? null, input.new_feature ?? null]);
    const pending = unfinishedSelection(rows);
    if (pending && signature !== JSON.stringify([pending.indexes, pending.mode, pending.feature ?? null, pending.new_feature ?? null])) {
      throw new ForemanError('Finish making the previous set of tasks first.', 409);
    }
    if (selected.some(row => row.task && row.task.suggested_from?.selection !== signature)) throw new ForemanError('A task was already made for one of these suggestions. Reopen the list to see it.', 409);
    if (input.feature !== undefined && (typeof input.feature !== 'string' || input.new_feature !== undefined)) throw new ForemanError('Choose one place for the tasks to land.');
    const attachments = source.research && selected.some(row => !row.task) ? [{ name: 'research-report.md',
      base64: Buffer.from((await store.readNote(project, source.task!.research!.note!)).content).toString('base64') }] : undefined;
    const existing = selected.find(row => row.task)?.task;
    let feature = existing?.feature;
    if (!existing) {
      feature = await selectionFeature(store, project, input);
      if (input.new_feature === undefined && !batch && input.feature === undefined && (source.research || source.review)) feature = source.task!.feature;
    }
    const created: Task[] = [];
    for (const [position, row] of selected.entries()) {
      const sourceAfter = source.review && (!batch || mode !== 'backlog') && (mode !== 'ordered' || position === 0) ? [id] : [];
      const after = selectionAfter(mode, created.at(-1)?.id, sourceAfter);
      const task = row.task ?? await store.createTask(project, {
        title: source.review ? reviewTitle(source, row) : row.title.length > 70 && source.message ? fallbackTitle(row.title) : row.title,
        request: source.research ? `${row.request}\n\nFrom research: ${source.task!.title} (${id})` : row.request,
        kind: row.kind, feature, after, backlog: true, links: scope === 'task' ? [id] : [], attachments,
      }, t => ({ ...t, ...(row.size ? { size: row.size } : {}), ...(source.research ? { from_research: id } : {}),
        ...(scope === 'project' && source.message?.state === 'failed' && source.message.repair_ignored_output
          ? { repair_ignored_output: source.message.repair_ignored_output } : {}),
        suggested_from: { source: source.key, index: row.index, selection: signature, ...(batch ? { position: position + 1, total: selected.length } : {}) } }));
      created.push(task);
    }
    if (source.task) await store.updateTask(id, t => {
      const links = created.map(child => child.id);
      return source.research ? { ...t, research: { ...t.research, created: [...new Set([...(t.research?.created ?? []), ...links])] } }
        : { ...t, suggestion_links: [...new Set([...(t.suggestion_links ?? []), ...links])] };
    });
    let message = source.message;
    if (message) {
      for (const [position, row] of selected.entries()) message.suggestions![row.index].done = created[position].id;
      message = await store.saveChat(scope, id, message);
    }
    if (mode !== 'backlog') {
      // Create the whole set before letting the worker pick up any member.
      for (const [position, task] of created.entries()) {
        if (task.suggested_from?.released || !task.backlog || task.state !== 'inbox' && task.state !== 'queued') continue;
        created[position] = await store.updateTask(task.id, current => current.suggested_from?.released || !current.backlog || !['inbox', 'queued'].includes(current.state)
          ? current : { ...current, backlog: false, suggested_from: { ...current.suggested_from!, released: true } });
      }
    }
    return { tasks: created, message, rows: created.map((task, i) => ({ index: selected[i].index, task: receiptView(task) })) };
  });
}

async function destination(store: ForemanStore, source: Source) {
  const targets = new Set(source.rows.filter(row => !row.alternative).map(row => row.project ?? source.project));
  const project = targets.size === 1 ? [...targets][0] : source.project;
  return project === source.project || (await store.listProjects()).some(p => p.id === project) ? project : source.project;
}
