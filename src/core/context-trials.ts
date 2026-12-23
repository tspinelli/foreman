import { createHash, randomInt } from 'node:crypto';
import { atomicWrite, textFile, withLock } from './files.ts';
import { saveProposal } from './proposals.ts';
import type { ForemanStore } from './store.ts';

export const contextLists = ['notes', 'map'] as const;
export type ContextList = typeof contextLists[number];
export type ContextAssignment = Partial<Record<ContextList, 'with' | 'without'>>;
type Phase = 'trial' | 'monitoring' | 'stopped' | 'off';
type State = Partial<Record<ContextList, { phase: Phase; proposal?: string; started?: string }>>;
export const contextListNames = { notes: 'Notes index', map: 'Map notes' };
export const contextList = (file: string): ContextList => file.startsWith('map/') ? 'map' : 'notes';
const statePath = (store: ForemanStore, project: string) => store.path('projects', project, 'context-trials.json');
export async function contextTrialState(store: ForemanStore, project: string): Promise<State> {
  return JSON.parse(await textFile(await statePath(store, project), '{}'));
}

export async function startMapTrial(store: ForemanStore, project: string, started: string) {
  const path = await statePath(store, project);
  await withLock(path, async () => {
    const state = await contextTrialState(store, project);
    if (state.map?.started || state.map?.phase === 'off' || state.map?.phase === 'stopped') return;
    state.map = { phase: state.map?.phase ?? 'trial', started };
    await atomicWrite(path, JSON.stringify(state));
  });
}

export function assignContextLists(state: State, available: Set<ContextList>, draw = randomInt): ContextAssignment {
  const assignment: ContextAssignment = {};
  for (const list of contextLists) {
    const phase = state[list]?.phase;
    if (list !== 'map' && available.has(list) && phase !== 'stopped' && phase !== 'off') {
      assignment[list] = draw(phase === 'monitoring' ? 20 : 5) === 0 ? 'without' : 'with';
    }
  }
  return assignment;
}

type Sample = { reads?: number | null; searches?: number | null; exploration: number | null; tokens: number; minutes: number; fixes: number; stuck: number };
type Metric = 'exploration' | 'tokens' | 'minutes' | 'fixes' | 'stuck';
const metrics: Metric[] = ['exploration', 'tokens', 'minutes', 'fixes', 'stuck'];
const sizes = ['small', 'medium', 'large'] as const;
export type ContextSample = Sample & { size: typeof sizes[number]; assignment: ContextAssignment };
function measure(rows: Sample[]) {
  const mean = (metric: Metric) => rows.reduce((sum, row) => sum + row[metric]!, 0) / rows.length;
  const explored = rows.filter(row => row.exploration !== null);
  const explorationMetric = (metric: 'reads' | 'searches') => {
    const values = rows.flatMap(row => row[metric] == null ? [] : [row[metric]]);
    return { n: values.length, average: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null };
  };
  return { reads: explorationMetric('reads'), searches: explorationMetric('searches'), n: rows.length, exploration_n: explored.length,
    exploration: explored.length ? explored.reduce((sum, row) => sum + row.exploration!, 0) / explored.length : null,
    tokens: rows.length ? mean('tokens') : null, minutes: rows.length ? mean('minutes') : null,
    fixes: rows.length ? mean('fixes') : null, stuck: rows.length ? mean('stuck') : null };
}

function trialScore(groups: { with: ReturnType<typeof measure>; without: ReturnType<typeof measure> }[]) {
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
  return scores.reduce((sum, value) => sum + value, 0) / scores.length;
}

export function contextTrialReport(list: ContextList, samples: ContextSample[]) {
  const strata = sizes.map(size => {
    const rows = samples.filter(sample => sample.size === size);
    return { size, with: rows.filter(sample => sample.assignment[list] === 'with'),
      without: rows.filter(sample => sample.assignment[list] === 'without') };
  });
  const groups = strata.map(group => ({ size: group.size, with: measure(group.with), without: measure(group.without) }));
  const withCount = groups.reduce((sum, group) => sum + group.with.n, 0);
  const withoutCount = groups.reduce((sum, group) => sum + group.without.n, 0);
  const score = trialScore(groups);
  const verdict = Math.min(withCount, withoutCount) >= 15 && Math.abs(score) >= 0.1
    && passesPermutationCheck(strata, Math.abs(score)) ? (score > 0 ? 'helps' : 'worse') : null;
  return { groups, withCount, withoutCount, verdict };
}

function passesPermutationCheck(strata: { with: Sample[]; without: Sample[] }[], observed: number) {
  // Shuffle whole tasks within each size, preserving arm counts and correlations between measures.
  const groups = strata.filter(group => group.with.length && group.without.length)
    .map(group => ({ rows: [...group.with, ...group.without], split: group.with.length }));
  // Fixed seed keeps the same evidence from yielding different verdicts on refresh.
  let seed = 1;
  let asExtreme = 1;
  for (let draw = 0; draw < 399; draw++) {
    const shuffled = groups.map(({ rows, split }) => {
      for (let i = rows.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = Math.floor(seed / 2 ** 32 * (i + 1));
        [rows[i], rows[j]] = [rows[j], rows[i]];
      }
      return { with: measure(rows.slice(0, split)), without: measure(rows.slice(split)) };
    });
    // Include ties and use a two-sided 5% cutoff with the observed assignment included.
    if (Math.abs(trialScore(shuffled)) + 1e-12 >= observed && ++asExtreme > 20) return false;
  }
  return true;
}

export async function advanceContextTrial(store: ForemanStore, project: string, list: ContextList, report: ReturnType<typeof contextTrialReport>) {
  if (list === 'map') {
    if (Math.min(report.withCount, report.withoutCount) >= 15 && report.verdict !== 'helps') {
      await store.disableProjectMapAfterTrial(project, { with: report.withCount, without: report.withoutCount });
    }
    return;
  }
  if (!report.verdict) return;
  const path = await statePath(store, project);
  await withLock(path, async () => {
    const state = await contextTrialState(store, project), phase = state[list]?.phase ?? 'trial';
    if (phase === 'off' || phase === 'stopped') return;
    if (report.verdict === 'helps') {
      if (phase === 'monitoring') return;
      state[list] = { ...state[list], phase: 'monitoring' };
    } else {
      if (Math.min(report.withCount, report.withoutCount) < 30) return;
      const id = createHash('sha256').update(JSON.stringify([project, list, 'context-trial'])).digest('hex').slice(0, 32);
      if (!await textFile(await store.path('projects', project, 'proposals', id + '.json'), '')) {
        await saveProposal(store, { id, project, kind: 'context-list-off', path: list, title: 'Turn off ' + contextListNames[list].toLowerCase(),
          why: `The trial found ${report.verdict} with ${report.withCount} tasks with the list and ${report.withoutCount} without it. Approve to leave this list out of future prompts. The notes stay available in Foreman.`,
          before: null, after: null, created: new Date().toISOString(), status: 'open' });
      }
      state[list] = { ...state[list], phase: 'stopped', proposal: id };
    }
    await atomicWrite(path, JSON.stringify(state));
    store.changes.emit('change', { path, project });
  });
}

export async function turnOffContextList(store: ForemanStore, project: string, list: ContextList, proposal: string) {
  const path = await statePath(store, project);
  await withLock(path, async () => {
    const state = await contextTrialState(store, project);
    state[list] = { ...state[list], phase: 'off', proposal };
    await atomicWrite(path, JSON.stringify(state));
    store.changes.emit('change', { path, project });
  });
}
