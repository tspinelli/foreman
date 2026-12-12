import type { IncomingMessage, ServerResponse } from 'node:http';
import { atomicWrite } from '../core/files.ts';
import { ForemanError, type Project, type Task } from '../core/types.ts';
import { usagePeriod, type ForemanStore } from '../core/store.ts';
import { git, resolveBase } from '../worker/git.ts';
import { lowRiskPath, readSwitch, validLowRiskFolder } from '../worker/low-risk.ts';
import { body, send } from './http.ts';

const landed = (task: Readonly<Task>) => task.state === 'done' && task.landed_commit && !task.unlanded;
const day = 24 * 60 * 60 * 1000;
const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ');

export function lowRiskDigest(tasks: readonly Readonly<Task>[], now = new Date()) {
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(yesterday.getDate() - 1);
  const rows = tasks.flatMap(task => {
    if (!landed(task) || !task.low_risk) return [];
    const at = Date.parse(task.low_risk.at);
    if (at < +yesterday || !(at <= +now)) return [];
    const text = oneLine(task.change_report?.plain_words ?? '');
    const change = text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text;
    return [{ at, id: task.id, title: task.title, change: change || oneLine(task.title), why: task.low_risk.why, undone: task.undone?.by }];
  }).sort((a, b) => b.at - a.at);
  return { today: rows.filter(row => row.at >= +today), yesterday: rows.filter(row => row.at < +today) };
}

async function eligibleFolders(project: Project) {
  const signal = AbortSignal.timeout(5000);
  const { commit } = await resolveBase(project.repo, signal, project.base);
  const tree = async (paths: string[]) => (await git(project.repo, ['ls-tree', '-d', '-z', '--name-only', '--full-tree', commit, '--', ...paths], signal))
    .split('\0').filter(validLowRiskFolder);
  const roots = (await tree([])).slice(0, 200);
  const nested = roots.length && roots.length < 200 ? await tree(roots.map(root => root + '/')) : [];
  return [...new Set([...roots, ...nested])].slice(0, 200).sort();
}

// Raw records carry the exact old path, even when the follow-up renamed the file.
async function touchesWrittenLines(repo: string, later: string, written: Set<string>, signal: AbortSignal) {
  const parent = later + '^1';
  const run = (args: string[]) => git(repo, args, signal);
  const patch = await run(['diff', '-z', '-U0', '-M', '--raw', '--no-ext-diff', '--no-textconv',
    '--no-color', '--no-relative', '--inter-hunk-context=0', parent, later, '--']);
  if (!patch) return false;
  const boundary = patch.indexOf('\0\0');
  if (boundary < 0 || patch.includes('\uFFFD')) throw new Error('Could not read the later patch.');
  const records = patch.slice(0, boundary).split('\0');
  const sections = patch.slice(boundary + 2).split(/^diff --git /m).slice(1);
  let section = 0;
  for (let i = 0; i < records.length;) {
    const [mode, , , , status] = records[i++].slice(1).split(' ');
    const file = records[i++];
    if (/^[RC]/.test(status)) i++;
    const diff = sections[section++];
    if (status === 'T') section++; // The first section deletes the old type.
    if (!diff) throw new Error('Could not match the later patch to the old file.');
    if (!mode.startsWith('100')) continue;
    for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)) {
      const start = Number(hunk[1]), count = Number(hunk[2] ?? 1);
      for (let first = start; first < start + count; first += 100) {
        const last = Math.min(first + 99, start + count - 1);
        const blame = await run(['blame', '--porcelain', '-L', `${first},${last}`, parent, '--', file]);
        const origins = [...blame.matchAll(/^([a-f0-9]{40}(?:[a-f0-9]{24})?) \d+ \d+(?: \d+)?$/gm)].map(match => match[1]);
        if (origins.some(commit => written.has(commit))) return true;
        if (origins.length !== last - first + 1) throw new Error('Could not account for every edited line.');
      }
    }
  }
  if (section !== sections.length) throw new Error('Could not account for every file in the later patch.');
  return false;
}

export async function lowRiskStats(store: ForemanStore, project: Project, from = -Infinity, to = Date.now()) {
  const tasks = (await store.listTaskSummaries(project.id, task => task)).filter(landed);
  const stats = { project: project.id, name: project.name, landings: 0, undone: 0, fixed_again: 0, unknown: 0 };
  const fixed = new Set<string>(), times = new Map<string, number>();
  const timeOf = async (task: Task) => {
    const saved = times.get(task.id);
    if (saved !== undefined) return saved;
    const at = task.low_risk?.at ?? (await store.readEvents(task.id)).findLast(event => event.data.action === 'landed')?.t ?? task.updated;
    const time = Date.parse(at);
    times.set(task.id, time);
    return time;
  };
  for (const task of tasks) {
    if (!task.low_risk) continue;
    const at = await timeOf(task);
    if (!(at >= from && at <= to)) continue;
    stats.landings++;
    if (task.undone) stats.undone++;
    const signal = AbortSignal.timeout(10000);
    try {
      let written: Set<string> | undefined;
      for (const later of tasks) {
        const commit = later.landed_commit!;
        if (commit === task.landed_commit || later.reverts?.task === task.id || fixed.has(later.id) ||
            Date.parse(later.created) > at + 14 * day || Date.parse(later.updated) < at) continue;
        const time = await timeOf(later);
        signal.throwIfAborted();
        if (!(time >= at && time <= at + 14 * day)) continue;
        if (![task.landed_commit, commit].every(value => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value!))) throw new Error('A landing commit was unavailable.');
        written ??= new Set((await git(project.repo, ['rev-list', `${task.landed_commit}^1..${task.landed_commit}`], signal)).split('\n'));
        if (await touchesWrittenLines(project.repo, commit, written, signal)) fixed.add(later.id);
      }
    } catch { stats.unknown++; }
  }
  stats.fixed_again = fixed.size;
  return stats;
}

export async function lowRiskRoutes(store: ForemanStore, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams) {
  if (path === '/api/low-risk') {
    if (req.method !== 'GET') throw new ForemanError('Use GET to read low-risk usage.', 405);
    const id = query.get('project');
    const { from, to } = usagePeriod({ from: query.get('from') ?? undefined, to: query.get('to') ?? undefined });
    const projects = id ? [await store.getProject(id)] : await store.listProjects();
    send(res, { projects: await Promise.all(projects.map(project => lowRiskStats(store, project, from, to))) });
    return true;
  }
  const match = /^\/api\/projects\/([a-z0-9-]+)\/low-risk$/.exec(path);
  if (!match) return false;
  const project = await store.getProject(match[1]);
  const settings = await readSwitch(store, project.id);
  const available = await eligibleFolders(project).catch(() => null);
  if (req.method === 'GET') send(res, { ...settings, available });
  else if (req.method === 'POST') {
    const { on, folders } = await body(req);
    if (typeof on !== 'boolean' || !Array.isArray(folders) || folders.length > 200 ||
        !folders.every(folder => validLowRiskFolder(folder) && (available?.includes(folder) || settings.folders.includes(folder)))) {
      throw new ForemanError('Choose folders from the project’s list and save again.');
    }
    const next = { on, folders: [...new Set(folders)] };
    await atomicWrite(await lowRiskPath(store, project.id), JSON.stringify(next, null, 2) + '\n');
    send(res, next);
  } else throw new ForemanError('Use GET or POST for low-risk settings.', 405);
  return true;
}
