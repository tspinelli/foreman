import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { atomicWrite, textFile, withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Ruling, type Task, type TaskInput } from './types.ts';

type Sync = { branch: string; tip: string; worktrees: string };
export function prepareSync(task: Task, sync: Sync): Task {
  return { ...task, state: 'landing', base: sync.tip, branch: 'foreman/' + task.id, worktree: join(sync.worktrees, task.project, task.id),
    landing: { checks_pending: true }, feature_work: { branch: sync.branch, action: 'sync', tip: sync.tip } };
}
type NoticeFields = {
  kind?: 'review' | 'nightly' | 'pre-release' | 'systemic' | 'lane' | 'feature-update' | 'update-check';
  level?: 'needs-you' | 'suggestion';
  plain?: { title: string; why: string; action: string };
  sources?: { id: string; title: string }[];
  weeklyCount?: number;
  group?: string;
  night?: string;
};
type Notice = NoticeFields & { id: string; finding?: string; seen?: number; last_seen?: string; resolved?: boolean; project: string; input: TaskInput; at: string; sync?: Sync; dismissed?: boolean; dismissed_at?: string; task?: string; snooze?: { at: number; until?: string } };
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
    for (const row of open) { row.resolved = true; delete row.snooze; }
    await atomicWrite(path, JSON.stringify(rows));
    store.changes.emit('change', { project, path });
  });
}

export async function postReviewNotice(store: ForemanStore, target: string, task: Task, reviewId: string, ruling: Ruling) {
  if (!ruling.suggest) return;
  await postNotice(store, target, { title: ruling.title!, request: ruling.request! + '\n\nFrom ' + task.id + ': ' + ruling.text, links: [task.id], backlog: true }, reviewId + ruling.id + task.id, undefined, undefined, {
    kind: 'review', level: 'suggestion', group: task.id,
    plain: { title: ruling.title!, why: ruling.reason, action: 'Add to backlog' },
    sources: [{ id: task.id, title: task.title }],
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
        const sameNight = nightly && (fields?.night && row.night
          ? fields.night === row.night : seen.toDateString() === last.toDateString());
        const repeat = !sameNight && (newestEvent === undefined || seen > last);
        const newerEvidence = row.snooze && newestEvent !== undefined && newestEvent > row.snooze.at;
        if (!repeat && !newerEvidence) return;
        if (repeat) {
          row.seen = (row.seen ?? (nightly && row.level === 'needs-you' ? 2 : 1)) + 1;
          row.last_seen = seen.toISOString();
          if (nightly || fields?.weeklyCount) Object.assign(row, fields, { input });
        }
        if (newerEvidence) {
          if (!nightly) Object.assign(row, fields, { input, level: row.level ?? fields?.level });
          delete row.snooze;
        }
        await atomicWrite(path, JSON.stringify(rows));
        store.changes.emit('change', { project, path });
        return;
      }
      if (row.dismissed && fields?.weeklyCount) {
        const baseline = row.weeklyCount ?? Number(row.input.request.match(/(\d+) events in the last seven local days/)?.[1] ?? 5);
        if (fields.weeklyCount < 2 * baseline) return;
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

export async function snoozeNotice(store: ForemanStore, id: string, duration: unknown) {
  if (duration !== 'day' && duration !== 'week' && duration !== 'reopen' && duration !== 'wake') {
    throw new ForemanError('Choose how long to snooze this suggestion, or press Wake.');
  }
  const path = await pathFor(store);
  return withLock(path, async () => {
    const rows = await taskNotices(store);
    const row = rows.find(row => row.id === id);
    if (!row) throw new ForemanError('Notice not found.', 404);
    if (row.task || row.dismissed || row.resolved || row.level === 'needs-you' || row.sync ||
        ((row.kind === 'nightly' || (!row.kind && row.input.title === 'Nightly tests failed')) && (row.seen ?? 0) >= 2) ||
        (!row.level && ['Pre-release tests failed', 'Foreman could not verify the update',
          'The start-up port is already in use', 'The executable needed for the start-up check could not be found'].includes(row.input.title))) {
      throw new ForemanError('This notice is no longer an open suggestion. Refresh the board.', 409);
    }
    if (duration === 'wake') delete row.snooze;
    else {
      const at = Date.now();
      row.snooze = { at };
      if (duration !== 'reopen') row.snooze.until = new Date(at + (duration === 'day' ? 1 : 7) * 86_400_000).toISOString();
    }
    await atomicWrite(path, JSON.stringify(rows));
    store.changes.emit('change', { project: row.project, path });
    return { snooze: row.snooze };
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

function reviewGroup(row: Notice) {
  return row.kind === 'review' || !row.kind ? row.group ?? row.input.links?.[0] : undefined;
}

export async function acceptNoticeGroup(store: ForemanStore, id: string, dismiss = false) {
  const path = await pathFor(store);
  return withLock(path, async () => {
    const rows = await taskNotices(store);
    const anchor = rows.find(row => row.id === id);
    const group = anchor && reviewGroup(anchor);
    if (!anchor || !group) throw new ForemanError('Review follow-ups not found.', 404);
    const open = rows.filter(row => row.project === anchor.project && reviewGroup(row) === group && !row.task && !row.dismissed && !row.resolved &&
      (!row.snooze || (row.snooze.until && Date.parse(row.snooze.until) <= Date.now())));
    const at = new Date().toISOString();
    let result: { task: string } | { dismissed: true };
    if (dismiss) {
      for (const row of open) { row.dismissed = true; row.dismissed_at = at; }
      result = { dismissed: true };
    } else {
      const source = 'notice-group:' + id;
      const existing = (await store.listTaskSummaries(anchor.project, t => ({ id: t.id, origin: t.suggested_from })))
        .find(t => t.origin?.source === source || (t.id === anchor.task && t.origin?.source.startsWith('notice-group:')));
      if (existing && anchor.task === existing.id) return { task: existing.id };
      const selected = existing ? new Set<string>(JSON.parse(existing.origin!.selection)) : new Set(open.map(row => row.id));
      if (!existing && !open.length) throw new ForemanError('There are no open follow-ups in this group.', 409);
      const task = existing?.id ?? (await store.createTask(anchor.project, {
        title: 'Follow-ups from the review of ' + group,
        request: open.map(row => '## ' + row.input.title.replace(/\s+/g, ' ') + '\n\n' + row.input.request).join('\n\n'),
        links: [group], backlog: true,
      }, task => ({ ...task, suggested_from: { source, index: 0, selection: JSON.stringify([...selected]) } }))).id;
      for (const row of open) if (selected.has(row.id)) { row.task = task; row.dismissed_at = at; }
      result = { task };
    }
    await atomicWrite(path, JSON.stringify(rows));
    store.changes.emit('change', { project: anchor.project, path });
    return result;
  });
}
