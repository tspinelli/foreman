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
type Notice = NoticeFields & { id: string; finding?: string; project: string; input: TaskInput; at: string; sync?: Sync; dismissed?: boolean; dismissed_at?: string; task?: string };
const pathFor = (store: ForemanStore) => store.path('task-notices.json');
export async function taskNotices(store: ForemanStore): Promise<Notice[]> {
  return JSON.parse(await textFile(await pathFor(store), '[]'));
}
export async function isSelfRepo(repo: string) {
  return await realpath(repo).catch(() => '') === await realpath(fileURLToPath(new URL('../../', import.meta.url)));
}
export async function postNotice(store: ForemanStore, project: string, input: TaskInput, key = input.title, sync?: Sync, newestEvent?: number, fields?: NoticeFields) {
  const path = await pathFor(store);
  const finding = createHash('sha256').update(JSON.stringify([project, key])).digest('hex');
  await withLock(path, async () => {
    const rows = await taskNotices(store);
    // Only these detectors used to include the detection week in the finding key.
    const weekly = key === input.title && (key.startsWith('Systemic fix: ') || key.startsWith('Tighten quick-change limits for '));
    for (const row of rows) {
      if ((row.finding ?? row.id) !== finding &&
          !(weekly && row.project === project && row.input.title === input.title)) continue;
      if (!row.task && !row.dismissed) return;
      if (newestEvent === undefined || newestEvent <= Date.parse(row.dismissed_at ?? row.at)) return;
    }
    const id = randomBytes(32).toString('hex');
    rows.unshift({ ...fields, id, finding, project, input, sync, at: new Date().toISOString() });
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
