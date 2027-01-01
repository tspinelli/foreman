import { textFile } from '../core/files.ts';
import { listProposals, type Proposal } from '../core/proposals.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Project } from '../core/types.ts';

const day = 86400000;
const waitText = (since: string, now: Date) => {
  const days = Math.max(0, Math.floor((+now - Date.parse(since)) / day));
  return days ? `Waiting ${days} ${days === 1 ? 'day' : 'days'}.` : 'Waiting less than a day.';
};
type Item = { id: string; kind: string; project: string; title: string; since: string; blocked: string; href: string };
type Source = { store: ForemanStore; project: Project; now: Date; proposals(): Promise<Proposal[]> };
type Kind = { announced?: boolean; collect(source: Source): Promise<Omit<Item, 'kind'>[]> };

function proposalsKind(matches: (proposal: Proposal, now: Date) => boolean, blocked: string): Kind {
  return { announced: true, async collect({ proposals, now, project }) {
    return (await proposals()).filter(p => p.project === project.id && p.status === 'open' && matches(p, now)).map(p => ({
      id: `proposal:${p.project}:${p.id}`, project: p.project, title: p.title, since: p.created, blocked, href: `/p/${encodeURIComponent(p.project)}/context`,
    }));
  } };
}
const KINDS: Record<string, Kind> = {
  rules: proposalsKind((p, now) => !p.kind.startsWith('skill-') && +now - Date.parse(p.created) > 2 * day, 'Agents are not following this rule yet.'),
  skill: proposalsKind(p => ['skill-new', 'skill-update', 'skill-promote'].includes(p.kind), 'Agents cannot use this skill yet.'),
  'self-update': { async collect({ store, project }) {
    const update = JSON.parse(await textFile(await store.path('self-update.json'), '{}'));
    if (update.project !== project.id || update.state !== 'available' || update.message !== 'An update is ready') return [];
    return [{ id: 'self-update:' + update.current, project: project.id, since: update.at, title: 'A Foreman update is ready.',
      blocked: 'Foreman is still running the old version.', href: '/settings' }];
  } },
};

export async function waitingItems(store: ForemanStore, projectId?: string, now = new Date(),
  notices?: { onError(): void }, readProposals = (id: string) => listProposals(store, id)) {
  const items: (Item & { wait: string })[] = [];
  for (const project of projectId ? [await store.getProject(projectId)] : await store.listProjects()) {
    let proposals: Promise<Proposal[]> | undefined;
    const source = { store, project, now, proposals: () => proposals ??= readProposals(project.id) };
    for (const [kind, collector] of Object.entries(KINDS)) {
      try {
        for (const item of await collector.collect(source)) items.push({ ...item, kind, wait: waitText(item.since, now) });
      } catch (error) { notices?.onError(); store.changes.emit('warning', String(error)); }
    }
  }
  return items;
}

export type SentNotices = Record<string, { ready?: string; reminder?: string }>;
export function dueNotices(items: Item[], sent: SentNotices, now: Date, origin = 'http://127.0.0.1:4317') {
  return items.flatMap(item => {
    const last = sent[item.id], ready = !KINDS[item.kind].announced && !last?.ready;
    const due = Date.parse(item.since) + 2 * day, announcedAt = Date.parse(last?.ready ?? '');
    // An item already overdue on its first poll gets two days between messages.
    const remindAt = announcedAt >= due ? announcedAt + 2 * day : due;
    if (!ready && (last?.reminder || +now < remindAt)) return [];
    const phase = ready ? 'ready' as const : 'reminder' as const;
    const link = origin + item.href;
    return [{ item, phase, text: `${ready ? '' : 'Reminder: '}${item.title} ${item.blocked} ${waitText(item.since, now)}\n${link}` }];
  });
}
