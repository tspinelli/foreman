import { readdir, unlink } from 'node:fs/promises';
import { atomicWrite, missing, safePath, textFile } from './files.ts';
import { ForemanError } from './types.ts';
import { finishedTask } from './task-index.ts';
import { areaName, joinRows, lineFault, renderRow, replayChange, rowSources, rowText, sameTarget, splitRows, wordingKey } from './standing-spec.ts';
import type { ForemanStore } from './store.ts';

export type CleanupReport = {
  kept: number; rewritten: number; merged: number; dropped: number;
  drops: { area: string; text: string; sources: string[]; reason: string }[];
};
export type CleanupResult = { areas: Map<string, string>; report: CleanupReport };
export type CleanSpec = (store: ForemanStore, project: string, areas: Map<string, string>) => Promise<() => Promise<CleanupResult>>;

type Line = { id: number; area: string; line: number; text: string; sources: string[]; fixed: boolean };
type Decision = { id: number; action?: unknown; text?: unknown; into?: unknown; reason?: unknown };
type Batch = (ids: number[], decisions: Map<number, Decision>, faults?: Map<number, string>) => Promise<unknown>;
type StartCleaning = (lines: Line[], run: (batch: Batch) => Promise<void>) => Promise<void>;
const batchSize = 200;

async function fixedLines(store: ForemanStore, project: string, rows: Map<string, string[]>) {
  const tasks = await store.listTaskSummaries(project, task => ({
    id: task.id, state: task.state, feature: task.feature, landed: Boolean(task.landed_commit && !task.undone),
    spec: task.state === 'done' ? replayChange(task)?.spec : task.spec,
    finish: task.feature_work?.action === 'finish' ? task.feature_work.branch : undefined,
    reverts: task.reverts?.task,
  }));
  const landed = tasks.filter(task => task.state === 'done' && task.landed);
  const reverted = new Set(landed.map(task => task.reverts));
  const finishedFeatures = new Set(landed.filter(task => task.finish && !reverted.has(task.id)).map(task => task.finish));
  const fixed = new Map<string, Set<number>>();
  for (const task of tasks) {
    if (!task.spec || ['inbox', 'planning', 'questions', 'plan-ready', 'cancelled'].includes(task.state)) continue;
    if (finishedTask(task) && !(task.feature && task.landed && !reverted.has(task.id) && !finishedFeatures.has(task.feature))) continue;
    const { behaviour, replacements } = task.spec;
    const area = behaviour?.area ?? task.spec.area;
    const list = rows.get(area);
    if (!list) continue;
    const positions = fixed.get(area) ?? new Set<number>();
    for (const { line, before } of [...behaviour?.changed ?? [], ...behaviour?.removed ?? [],
      ...Object.entries(replacements ?? {}).map(([line, target]) => ({ line: Number(line), before: target.before }))]) {
      if (!before) continue;
      const matches = (row: string) => row.startsWith('- ') && sameTarget(row, before);
      const index = list[line - 1] && matches(list[line - 1]) ? line - 1 : list.findIndex(matches);
      if (index !== -1) positions.add(index);
    }
    fixed.set(area, positions);
  }
  return fixed;
}

function numberedLines(rows: Map<string, string[]>, fixed: Map<string, Set<number>>) {
  const lines: Line[] = [];
  for (const [area, list] of rows) {
    for (const [index, row] of list.entries()) {
      if (!row.startsWith('- ')) continue;
      lines.push({ id: lines.length + 1, area, line: index + 1, text: rowText(row), sources: rowSources(row), fixed: fixed.get(area)?.has(index) ?? false });
    }
  }
  return lines;
}

function decisionFault(line: Line, decision: Decision, lines: Line[], decisions: Map<number, Decision>) {
  if (decision.action === 'keep') return lineFault(line.text);
  if (decision.action === 'rewrite') return lineFault(decision.text);
  if (decision.action === 'drop') {
    if (typeof decision.reason === 'string' && decision.reason.trim() && decision.reason.length <= 300) return;
    return 'Give a brief reason for dropping the line.';
  }
  if (decision.action === 'merge') {
    const target = typeof decision.into === 'number' && lines[decision.into - 1];
    const other = target && decisions.get(target.id);
    if (target && !target.fixed && target.id !== line.id && other &&
        (other.action === 'keep' && !lineFault(target.text) || other.action === 'rewrite' && !lineFault(other.text))) return;
    return 'Merge into a different line that stays, passes the line rules and is not fixed.';
  }
  return 'Choose keep, rewrite, merge or drop.';
}

function decisionFaults(lines: Line[], decisions: Map<number, Decision>) {
  const faults = new Map<number, string>();
  const wording = new Map(lines.filter(line => line.fixed).map(line => [wordingKey(line.text), line]));
  for (const line of lines) {
    if (line.fixed) continue;
    const decision = decisions.get(line.id)!;
    const fault = decisionFault(line, decision, lines, decisions);
    if (fault) faults.set(line.id, fault);
  }
  // Prefer a kept line over a rewrite with the same wording, regardless of batch order.
  for (const action of ['keep', 'rewrite']) {
    for (const line of lines) {
      const decision = decisions.get(line.id);
      if (line.fixed || decision?.action !== action || faults.has(line.id)) continue;
      const key = wordingKey(action === 'keep' ? line.text : decision.text as string);
      const first = wording.get(key);
      if (first) faults.set(line.id, `This wording already appears on line ${first.id}.` +
        (first.fixed ? ' That line is fixed.' : ' Merge into that line if it describes the same behaviour.'));
      else wording.set(key, line);
    }
  }
  for (const [id, decision] of decisions) {
    if (decision.action === 'merge' && faults.has(decision.into as number))
      faults.set(id, 'The merge target has an invalid decision. Choose a line that stays.');
  }
  return faults;
}

function applyDecisions(original: Map<string, string>, lines: Line[], decisions: Map<number, Decision>): CleanupResult {
  const report: CleanupReport = { kept: 0, rewritten: 0, merged: 0, dropped: 0, drops: [] };
  const merged = new Map<number, Set<string>>();
  for (const { id, sources } of lines) {
    const decision = decisions.get(id);
    if (decision?.action !== 'merge') continue;
    const into = decision.into as number;
    const all = merged.get(into) ?? new Set(lines[into - 1].sources);
    for (const source of sources) all.add(source);
    merged.set(into, all);
  }
  const rows = new Map([...original].map(([area, content]) => [area, splitRows(content) as (string | null)[]]));
  for (const line of lines) {
    const list = rows.get(line.area)!;
    const decision = decisions.get(line.id);
    const sources = merged.get(line.id);
    if (decision?.action === 'drop') {
      report.dropped++;
      report.drops.push({ area: line.area, text: line.text, sources: line.sources, reason: (decision.reason as string).trim() });
      list[line.line - 1] = null;
    } else if (decision?.action === 'merge') {
      report.merged++;
      list[line.line - 1] = null;
    } else if (decision?.action === 'rewrite') {
      report.rewritten++;
      list[line.line - 1] = renderRow([...(sources ?? line.sources)].join(', '), decision.text as string);
    } else {
      report.kept++;
      if (sources?.size) list[line.line - 1] = '- ' + line.text + ' <!-- task: ' + [...sources].join(', ') + ' -->';
    }
  }
  const areas = new Map(original);
  for (const [area, list] of rows) {
    const kept = list.filter(row => row !== null);
    const before = original.get(area)!;
    const old = splitRows(before);
    if (kept.length < list.length && kept.every(row => !row.trim())) areas.delete(area);
    else if (list.some((row, index) => row !== old[index]))
      areas.set(area, before.endsWith('\n') ? joinRows(kept) : kept.join('\n'));
  }
  return { areas, report };
}

export function specCleaner(start: StartCleaning): CleanSpec {
  return async (store, project, areas) => {
    const rows = new Map([...areas].map(([area, content]) => [area, splitRows(content)]));
    const lines = numberedLines(rows, await fixedLines(store, project, rows));
    const editable = lines.filter(line => !line.fixed);
    const decisions = new Map<number, Decision>();
    if (editable.length) await start(lines, async batch => {
      const collect = async (ids: number[], faults?: Map<number, string>) => {
        const answer = await batch(ids, decisions, faults);
        const remaining = new Set(ids);
        if (!Array.isArray(answer)) throw new Error('Rebuild did not return a list of decisions.');
        for (const decision of answer) {
          if (!remaining.delete(decision?.id)) throw new Error('Rebuild returned an extra or repeated line decision.');
          decisions.set(decision.id, decision);
        }
        if (remaining.size) throw new Error('Rebuild skipped a required line decision.');
      };
      for (let i = 0; i < editable.length; i += batchSize)
        await collect(editable.slice(i, i + batchSize).map(line => line.id));
      const faults = decisionFaults(lines, decisions);
      const corrections = [...faults.keys()];
      for (let i = 0; i < corrections.length; i += batchSize)
        await collect(corrections.slice(i, i + batchSize), faults);

    });
    return async () => {
      // Check the original rows again immediately before applying pending landings and saving.
      const fixed = await fixedLines(store, project, rows);
      const newlyFixed = new Set<number>();
      for (const line of editable) {
        if (!fixed.get(line.area)?.has(line.line - 1)) continue;
        line.fixed = true;
        newlyFixed.add(line.id);
        decisions.delete(line.id);
      }
      for (const [id, decision] of decisions) {
        if (decision.action === 'merge' && newlyFixed.has(decision.into as number)) decisions.set(id, { id, action: 'keep' });
      }
      for (const [id, reason] of decisionFaults(lines, decisions)) decisions.set(id, { id, action: 'drop', reason });
      return applyDecisions(areas, lines, decisions);
    };
  };
}

async function areaFiles(root: string) {
  const names = await readdir(root).catch(error => { if (missing(error)) return []; throw error; });
  return names.filter(name => name.endsWith('.md') && areaName.test(name.slice(0, -3)));
}

export async function readAreas(root: string) {
  return new Map(await Promise.all((await areaFiles(root)).map(async name =>
    [name.slice(0, -3), await textFile(await safePath(root, name))] as const)));
}

async function writeAreas(root: string, areas: Map<string, string>, previous: Map<string, string>) {
  for (const [area, content] of areas)
    if (previous.get(area) !== content) await atomicWrite(await safePath(root, area + '.md'), content);
  for (const area of previous.keys())
    if (!areas.has(area)) await unlink(await safePath(root, area + '.md')).catch(error => { if (!missing(error)) throw error; });
}

const undoMarker = (root: string) => safePath(root, 'previous', 'undo');
const canUndo = async (root: string) => Boolean(await textFile(await undoMarker(root), ''));
export async function clearSpecUndo(root: string) {
  await unlink(await undoMarker(root)).catch(error => { if (!missing(error)) throw error; });
}

export async function restoreSpec(root: string, running: boolean) {
  if (running || !await canUndo(root))
    throw new ForemanError('Undo is no longer available. Open Spec to see the current lines.', 409);
  const previous = await readAreas(await safePath(root, 'previous'));
  if (!previous.size) throw new ForemanError('The earlier spec could not be read.');
  const current = await readAreas(root);
  try {
    await writeAreas(root, previous, current);
    await clearSpecUndo(root);
  } catch (error) {
    await writeAreas(root, current, await readAreas(root));
    throw error;
  }
}

export async function cleanupSummary(root: string, report: CleanupReport | undefined, titles: Map<string, string> | null) {
  return { undo: await canUndo(root),
    ...(titles && report && { rebuild: { ...report, drops: report.drops.map(drop => ({
      ...drop, tasks: drop.sources.map(task => ({ task, title: titles.get(task) })),
    })) } }),
  };
}

export async function saveSpecBuild(root: string, status: string, areas: Map<string, string>,
  info: { count?: number; built?: string; rebuild?: CleanupReport }, cleanup: boolean) {
  const current = await readAreas(root);
  const changed = areas.size !== current.size || [...areas].some(([area, content]) => content !== current.get(area));
  const backup = cleanup && changed ? await safePath(root, 'previous') : undefined;
  const reportPath = backup && await safePath(backup, 'report.json');
  const earlierBackup = backup && await readAreas(backup);
  const earlierReport = reportPath && await textFile(reportPath, '');
  const earlierUndo = (backup || !cleanup) && await canUndo(root);
  try {
    if (backup || !cleanup) await clearSpecUndo(root);
    if (backup && earlierBackup && reportPath) {
      await writeAreas(backup, current, earlierBackup);
      await atomicWrite(reportPath, JSON.stringify(info.rebuild));
    }
    await writeAreas(root, areas, current);
    await atomicWrite(status, JSON.stringify(info));
    if (backup) await atomicWrite(await undoMarker(root), 'yes');
  } catch (error) {
    await writeAreas(root, current, await readAreas(root));
    if (backup && earlierBackup && reportPath) {
      await writeAreas(backup, earlierBackup, await readAreas(backup));
      if (earlierReport) await atomicWrite(reportPath, earlierReport);
      else await unlink(reportPath).catch(error => { if (!missing(error)) throw error; });
    }
    if (earlierUndo) await atomicWrite(await undoMarker(root), 'yes');
    throw error;
  }
}
