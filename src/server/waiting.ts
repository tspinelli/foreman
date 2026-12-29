import { textFile } from '../core/files.ts';
import { mapReviewState } from '../core/map-usage.ts';
import { listProposals, type Proposal } from '../core/proposals.ts';
import type { ForemanStore } from '../core/store.ts';
import { mapOn, mapStaleDefaults, type Project, type Settings } from '../core/types.ts';
import { baseHead, git } from '../worker/git.ts';

const day = 86400000;
const waitText = (since: string, now: Date) => {
  const days = Math.max(0, Math.floor((+now - Date.parse(since)) / day));
  return days ? `Waiting ${days} ${days === 1 ? 'day' : 'days'}.` : 'Waiting less than a day.';
};
type Item = { id: string; kind: string; project: string; title: string; since: string; blocked: string; href: string;
  stale?: { behind: number; days: number }; action?: { label: string; post: string } };
type Source = { store: ForemanStore; project: Project; settings: Settings; now: Date; proposals(): Promise<Proposal[]>; hidden?: Set<string> };
type Kind = { announced?: boolean; collect(source: Source): Promise<Omit<Item, 'kind'>[]> };

async function mapStaleness(repo: string, commit: string, base: string | undefined, settings: Settings) {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) return;
  try {
    const signal = AbortSignal.timeout(5000), head = await baseHead(repo, signal, base);
    if (head === commit) return;
    const behind = Number(await git(repo, ['rev-list', '--count', commit + '..' + head], signal));
    const times = await git(repo, ['show', '-s', '--format=%ct', head, commit], signal);
    const [end, start] = times.split('\n').map(Number);
    const days = Math.max(0, (end - start) / 86400);
    if (behind > (settings.map_stale_commits ?? mapStaleDefaults.map_stale_commits) || days > (settings.map_stale_days ?? mapStaleDefaults.map_stale_days)) return { behind, days: Math.ceil(days) };
  } catch { /* An unavailable base does not prevent review. */ }
}

function proposalsKind(matches: (proposal: Proposal, now: Date) => boolean, blocked: string): Kind {
  return { announced: true, async collect({ proposals, now, project }) {
    return (await proposals()).filter(p => p.project === project.id && p.status === 'open' && matches(p, now)).map(p => ({
      id: `proposal:${p.project}:${p.id}`, project: p.project, title: p.title, since: p.created, blocked, href: `/p/${encodeURIComponent(p.project)}/context`,
    }));
  } };
}
const KINDS: Record<string, Kind> = {
  map: { async collect({ store, project, settings, hidden }) {
    const enabled = mapOn(project);
    if (!enabled && !hidden) return [];
    const state = await mapReviewState(store, project.id);
    if (state.status !== 'review' || state.approved || !state.finished) return [];
    const generation = `map:${project.id}:${state.finished}`;
    // Keep notice history when mapping is turned off and the same draft can be enabled again.
    if (!enabled) { hidden?.add(generation); return []; }
    const stale = await mapStaleness(project.repo, state.commit, project.base, settings);
    const id = encodeURIComponent(project.id);
    return [{ id: generation, project: project.id, since: state.finished,
      title: 'The project map is ready for your review.', blocked: 'Agents are not using it yet.', href: `/p/${id}/settings#project-map`,
      ...(stale && { stale, action: { label: 'Refresh and review', post: `/api/projects/${id}/map` } }) }];
  } },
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
  notices?: { hidden: Set<string>; onError(): void }, readProposals = (id: string) => listProposals(store, id)) {
  const settings = await store.readSettings(), items: (Item & { wait: string })[] = [];
  for (const project of projectId ? [await store.getProject(projectId)] : await store.listProjects()) {
    let proposals: Promise<Proposal[]> | undefined;
    const source = { store, project, settings, now, hidden: notices?.hidden, proposals: () => proposals ??= readProposals(project.id) };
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
    // A draft already overdue on its first poll gets two days between messages.
    const remindAt = announcedAt >= due ? announcedAt + 2 * day : due;
    if (!ready && (last?.reminder || +now < remindAt)) return [];
    const phase = ready ? 'ready' as const : 'reminder' as const;
    const link = origin + item.href;
    return [{ item, phase, text: `${ready ? '' : 'Reminder: '}${item.title} ${item.blocked} ${waitText(item.since, now)}\n${link}` }];
  });
}
