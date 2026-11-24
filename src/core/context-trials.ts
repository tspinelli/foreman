import { createHash, randomInt } from 'node:crypto';
import { atomicWrite, textFile, withLock } from './files.ts';
import { saveProposal } from './proposals.ts';
import type { ForemanStore } from './store.ts';

export const contextLists = ['notes', 'map'] as const;
export type ContextList = typeof contextLists[number];
export type ContextAssignment = Partial<Record<ContextList, 'with' | 'without'>>;
type Phase = 'trial' | 'monitoring' | 'stopped' | 'off';
type State = Partial<Record<ContextList, { phase: Phase; proposal?: string }>>;
export const contextListNames = { notes: 'Notes index', map: 'Map notes' };
export const contextList = (file: string): ContextList => file.startsWith('map/') ? 'map' : 'notes';
const statePath = (store: ForemanStore, project: string) => store.path('projects', project, 'context-trials.json');
export async function contextTrialState(store: ForemanStore, project: string): Promise<State> {
  return JSON.parse(await textFile(await statePath(store, project), '{}'));
}

export function assignContextLists(state: State, available: Set<ContextList>, draw = randomInt): ContextAssignment {
  const assignment: ContextAssignment = {};
  for (const list of contextLists) {
    const phase = state[list]?.phase;
    if (available.has(list) && phase !== 'stopped' && phase !== 'off') {
      assignment[list] = draw(phase === 'monitoring' ? 20 : 5) === 0 ? 'without' : 'with';
    }
  }
  return assignment;
}

type Sample = { exploration: number | null; tokens: number; minutes: number; fixes: number; stuck: number };
type Metric = keyof Sample;
const metrics: Metric[] = ['exploration', 'tokens', 'minutes', 'fixes', 'stuck'];
const sizes = ['small', 'medium', 'large'] as const;
export type ContextSample = Sample & { size: typeof sizes[number]; assignment: ContextAssignment };
function measure(rows: Sample[]) {
  const mean = (metric: Metric) => rows.reduce((sum, row) => sum + row[metric]!, 0) / rows.length;
  const explored = rows.filter(row => row.exploration !== null);
  return { n: rows.length, exploration_n: explored.length,
    exploration: explored.length ? explored.reduce((sum, row) => sum + row.exploration!, 0) / explored.length : null,
    tokens: rows.length ? mean('tokens') : null, minutes: rows.length ? mean('minutes') : null,
    fixes: rows.length ? mean('fixes') : null, stuck: rows.length ? mean('stuck') : null };
}

export function contextTrialReport(list: ContextList, samples: ContextSample[]) {
  const groups = sizes.map(size => {
    const rows = samples.filter(s => s.size === size);
    return { size, with: measure(rows.filter(s => s.assignment[list] === 'with')),
      without: measure(rows.filter(s => s.assignment[list] === 'without')) };
  });
  const count = (side: 'with' | 'without') => groups.reduce((sum, group) => sum + group[side].n, 0);
  const withCount = count('with'), withoutCount = count('without');
  const comparable = groups.filter(group => group.with.n && group.without.n);
  const scores = metrics.flatMap(metric => {
    let sum = 0, weight = 0;
    for (const group of comparable) {
      const a = group.with[metric], b = group.without[metric];
      if (a === null || b === null) continue;
      const n = metric === 'exploration' ? Math.min(group.with.exploration_n, group.without.exploration_n) : Math.min(group.with.n, group.without.n);
      // Fixes and stuck rates use absolute differences so rare events cannot dominate the score.
      sum += n * (b - a) / (metric === 'fixes' || metric === 'stuck' ? Math.max(1, a, b) : Math.max(a, b, Number.EPSILON));
      weight += n;
    }
    return weight ? [sum / weight] : [];
  });
  const score = scores.reduce((sum, value) => sum + value, 0) / scores.length;
  const verdict = Math.min(withCount, withoutCount) < 15 || !comparable.length ? null
    : score >= 0.1 ? 'helps' : score <= -0.1 ? 'worse' : 'no measurable difference';
  return { groups, withCount, withoutCount, verdict };
}

export async function advanceContextTrial(store: ForemanStore, project: string, list: ContextList, report: ReturnType<typeof contextTrialReport>) {
  if (!report.verdict) return;
  const path = await statePath(store, project);
  await withLock(path, async () => {
    const state = await contextTrialState(store, project), phase = state[list]?.phase ?? 'trial';
    if (phase === 'off' || phase === 'stopped') return;
    if (report.verdict === 'helps') {
      if (phase === 'monitoring') return;
      state[list] = { phase: 'monitoring' };
    } else {
      if (Math.min(report.withCount, report.withoutCount) < 30) return;
      const id = createHash('sha256').update(JSON.stringify([project, list, 'context-trial'])).digest('hex').slice(0, 32);
      if (!await textFile(await store.path('projects', project, 'proposals', id + '.json'), '')) {
        await saveProposal(store, { id, project, kind: 'context-list-off', path: list, title: 'Turn off ' + contextListNames[list].toLowerCase(),
          why: `The trial found ${report.verdict} with ${report.withCount} tasks with the list and ${report.withoutCount} without it. Approve to leave this list out of future prompts. The notes stay available in Foreman.`,
          before: null, after: null, created: new Date().toISOString(), status: 'open' });
      }
      state[list] = { phase: 'stopped', proposal: id };
    }
    await atomicWrite(path, JSON.stringify(state));
    store.changes.emit('change', { path, project });
  });
}

export async function turnOffContextList(store: ForemanStore, project: string, list: ContextList, proposal: string) {
  const path = await statePath(store, project);
  await withLock(path, async () => {
    const state = await contextTrialState(store, project);
    state[list] = { phase: 'off', proposal };
    await atomicWrite(path, JSON.stringify(state));
    store.changes.emit('change', { path, project });
  });
}
