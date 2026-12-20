import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { atomicWrite, textFile, withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Task, type TaskInput } from './types.ts';

type Sync = { branch: string; tip: string; worktrees: string };
export function prepareSync(task: Task, sync: Sync): Task {
  return { ...task, state: 'landing', base: sync.tip, branch: 'foreman/' + task.id, worktree: join(sync.worktrees, task.project, task.id),
    landing: { checks_pending: true }, feature_work: { branch: sync.branch, action: 'sync', tip: sync.tip } };
}
type NoticeFields = {
  kind?: 'review' | 'nightly' | 'pre-release' | 'systemic' | 'lane' | 'feature-update' | 'update-check';
  level?: 'needs-you' | 'suggestion';
  plain?: { title: string; why: string; action: string };
  group?: string;
};
type Notice = NoticeFields & { id: string; finding?: string; seen?: number; last_seen?: string; resolved?: boolean; project: string; input: TaskInput; at: string; sync?: Sync; dismissed?: boolean; dismissed_at?: string; task?: string };
const pathFor = (store: ForemanStore) => store.path('task-notices.json');
export async function taskNotices(store: ForemanStore): Promise<Notice[]> {
  return JSON.parse(await textFile(await pathFor(store), '[]'));
}
export async function isSelfRepo(repo: string) {
  return await realpath(repo).catch(() => '') === await realpath(fileURLToPath(new URL('../../', import.meta.url)));
}
const findingId = (project: string, key: string) => createHash('sha256').update(JSON.stringify([project, key])).digest('hex');

export async function resolveNotices(store: ForemanStore, project: string, kind: NonNullable<NoticeFields['kind']>, keep?: (request: string) => boolean) {
  const path = await pathFor(store);
  await withLock(path, async () => {
    const rows = await taskNotices(store);
    const open = rows.filter(row => row.project === project && !row.task && !row.dismissed && !row.resolved &&
      (row.kind === kind || (!row.kind && kind === 'nightly' && row.input.title === 'Nightly tests failed')) &&
      !keep?.(row.input.request));
    if (!open.length) return;
    for (const row of open) row.resolved = true;
    await atomicWrite(path, JSON.stringify(rows));
    store.changes.emit('change', { project, path });
  });
}

export async function postNotice(store: ForemanStore, project: string, input: TaskInput, key = input.title, sync?: Sync, newestEvent?: number, fields?: NoticeFields) {
  const path = await pathFor(store);
  const finding = findingId(project, key);
  await withLock(path, async () => {
    const rows = await taskNotices(store);
    // Only these detectors used to include the detection week in the finding key.
    const weekly = key === input.title && (key.startsWith('Systemic fix: ') || key.startsWith('Tighten quick-change limits for '));
    for (const row of rows) {
      // The nightly reporter has already closed streaks with no shared failures.
      const nightly = fields?.kind === 'nightly' && !row.task && !row.dismissed && (!row.kind || row.kind === 'nightly');
      if ((row.finding ?? row.id) !== finding &&
          !((weekly || nightly) && row.project === project && row.input.title === input.title)) continue;
      if (row.resolved) continue;
      if (!row.task && !row.dismissed) {
        const last = new Date(row.last_seen ?? row.at);
        const seen = new Date(newestEvent ?? Date.now());
        if (newestEvent !== undefined && seen <= last) return;
        if (fields?.kind === 'nightly' && seen.toDateString() === last.toDateString()) return;
        row.seen = (row.seen ?? 1) + 1;
        row.last_seen = seen.toISOString();
        if (fields?.kind === 'nightly') Object.assign(row, fields, { input });
        await atomicWrite(path, JSON.stringify(rows));
        store.changes.emit('change', { project, path });
        return;
      }
      if (newestEvent === undefined || newestEvent <= Date.parse(row.dismissed_at ?? row.at)) return;
    }
    const id = randomBytes(32).toString('hex');
    const at = new Date().toISOString();
    rows.unshift({ ...fields, id, finding, project, input, sync, at, seen: 1, last_seen: at });
    await atomicWrite(path, JSON.stringify(rows));
    store.changes.emit('change', { project, path });
  });
}
export function acceptNotice(store: ForemanStore, id: string): Promise<{ task: string }>;
export function acceptNotice(store: ForemanStore, id: string, dismiss: boolean): Promise<{ task: string } | { dismissed: true }>;
export async function acceptNotice(store: ForemanStore, id: string, dismiss = false) {
  const path = await pathFor(store);
  return withLock(path, async () => {
    const rows = await taskNotices(store);
    const row = rows.find(row => row.id === id);
    if (!row) throw new ForemanError('Notice not found.', 404);
    if (row.resolved) throw new ForemanError('This notice has already been resolved.', 409);
    if (dismiss) {
      row.dismissed = true;
      row.dismissed_at ??= new Date().toISOString();
      await atomicWrite(path, JSON.stringify(rows));
      store.changes.emit('change', { project: row.project, path });
      return { dismissed: true as const };
    }
    if (row.dismissed) throw new ForemanError('This notice was dismissed.', 409);
    if (!row.task) {
      const source = 'notice:' + row.id;
      const existing = (await store.listTaskSummaries(row.project, t => ({ id: t.id, source: t.suggested_from?.source }))).find(t => t.source === source);
      row.task = existing?.id ?? (await store.createTask(row.project, row.input, task => ({
        ...(row.sync ? prepareSync(task, row.sync) : task), suggested_from: { source, index: 0, selection: '[]' },
      }))).id;
      row.dismissed_at = new Date().toISOString();
      await atomicWrite(path, JSON.stringify(rows));
      store.changes.emit('change', { project: row.project, path });
    }
    return { task: row.task };
  });
}
