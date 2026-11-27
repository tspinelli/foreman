import { mapOn, type Task, type Usage } from '../core/types.ts';
import type { ForemanStore } from '../core/store.ts';
import { enabledNote } from '../core/context.ts';
import { contextTrialReports } from './insights.ts';
import { newTokens } from './usage-summary.ts';

const before = (a: Usage, b: Usage) => a.started < b.started || a.started === b.started && a.run < b.run;

function matchedDifference<T>(groups: { with: T; without: T }[], count: (side: T) => number, average: (side: T) => number, minimum: number) {
  let total = 0, weight = 0;
  for (const group of groups) {
    const a = count(group.with), b = count(group.without);
    if (!a || !b) continue;
    const matched = Math.min(a, b);
    total += matched * (average(group.with) - average(group.without));
    weight += matched;
  }
  return weight >= minimum ? Math.round(total / weight) || 0 : null;
}

function offer(run: Usage) {
  const bytes = run.context_bytes;
  const notes = bytes?.notes_index !== undefined ? bytes.notes_index > 0
    : run.notes_index_chars === 0 ? false
    : run.map_index === false && run.notes_index_chars !== undefined ? run.notes_index_chars > 0 : undefined;
  const map = run.map_index ?? (bytes?.map_index === undefined ? undefined : bytes.map_index > 0);
  return { notes, map, either: notes || map ? true : notes === false && map === false ? false : undefined };
}

export async function contextUsage(store: ForemanStore, tasks: Task[], usage: Usage[], from: number, to: number, project?: string) {
  const first = new Map<string, Usage>();
  for (const run of usage) {
    if (run.step !== 'code' && !(run.step === 'chat' && run.chat_step === 'code' && run.budget_epoch)) continue;
    const prior = first.get(run.task);
    if (!prior || before(run, prior) || run.run === prior.run && run.started === prior.started && run.ended) first.set(run.task, run);
  }

  const projects = (await store.listProjects()).filter(p => !project || p.id === project);
  return Promise.all(projects.map(async p => {
    const own = tasks.filter(task => task.project === p.id && task.kind !== 'research');
    const groups = ['small', 'medium', 'large'].map(size => ({ size, with: [] as Usage[], without: [] as Usage[] }));
    const notes = { offered: 0, opened: 0 }, map = { offered: 0, opened: 0 };
    for (const task of own) {
      const run = first.get(task.id);
      if (!run?.ended || Date.parse(run.started) < from || Date.parse(run.started) > to) continue;
      const offered = offer(run);
      notes.offered += Number(!!offered.notes);
      map.offered += Number(!!offered.map);
      notes.opened += Number(!!run.notes_opened?.some(note => !note.startsWith('map/')));
      map.opened += Number(!!(run.map_notes_opened?.length || run.notes_opened?.some(note => note.startsWith('map/'))));
      if (offered.either !== undefined) groups.find(g => g.size === task.size)![offered.either ? 'with' : 'without'].push(run);
    }
    const difference = (metric: (run: Usage) => number | undefined) => {
      const values = (runs: Usage[]) => runs.map(metric).filter((n): n is number => n !== undefined);
      return matchedDifference(groups.map(g => ({ with: values(g.with), without: values(g.without) })),
        side => side.length, side => side.reduce((sum, n) => sum + n, 0) / side.length, 5);
    };

    const mapped = mapOn(p) && (await store.listNotes(p.id, false)).some(note => note.file.startsWith('map/') && enabledNote(p, note));
    const report = mapped ? (await contextTrialReports(store, p.id, own, usage)).find(report => report.list === 'map') : undefined;
    const trialDifference = report && {
      reads: matchedDifference(report.groups, side => side.reads.n, side => side.reads.average!, 15),
      searches: matchedDifference(report.groups, side => side.searches.n, side => side.searches.average!, 15),
      tokens: matchedDifference(report.groups, side => side.n, side => side.tokens!, 15),
      minutes: matchedDifference(report.groups, side => side.n, side => side.minutes!, 15),
      fixes: matchedDifference(report.groups, side => side.n, side => side.fixes!, 15),
    };
    return { project: p.id, notes, map,
      offered: groups.reduce((n, g) => n + g.with.length, 0),
      withheld: groups.reduce((n, g) => n + g.without.length, 0),
      difference: { reads: difference(run => run.exploration?.reads), searches: difference(run => run.exploration?.searches), tokens: difference(newTokens) },
      trial: report && { offered: report.withCount, withheld: report.withoutCount, difference: trialDifference },
    };
  }));
}
