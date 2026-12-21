import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { ForemanError, type Task } from '../core/types.ts';
import { looksSecret } from '../core/secrets.ts';
import { withLock } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { subscriptionEnvironment } from './runner.ts';
import { fileURLToPath } from 'node:url';
import { git } from './git.ts';

const codeFolder = fileURLToPath(new URL('../../', import.meta.url));

async function measure(folder: string) {
  const signal = AbortSignal.timeout(5000);
  const run = (args: string[]) => git(folder, args, signal);
  const sizes = async (revision: string) => {
    const tree = await run(['ls-tree', '-r', '-l', '-z', revision, '--', 'src', 'scripts']);
    const files = new Map<string, number>();
    for (const entry of tree.split('\0')) {
      const match = /^100\d+ blob \w+ +(\d+)\t(.+\.(?:ts|js|css|html))$/s.exec(entry);
      if (match) files.set(match[2], Number(match[1]));
    }
    return files;
  };

  const current = await sizes('HEAD');
  const baseline = await run(['rev-list', '--first-parent', '-1', '--before=14 days ago', 'HEAD']).catch(() => '');
  const previous = baseline ? await sizes(baseline).catch(() => undefined) : undefined;
  return [...current].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([file, size]) => {
    const before = previous?.get(file);
    const growth = previous ? size - (before ?? 0) : null;
    return { file, size, growth, suggest: before !== undefined && before > 0 && size * 100 >= before * 105 };
  });
}

// Machine refreshes every five seconds. Share a minute of results across viewers.
let cached: { until: number; rows: ReturnType<typeof measure> } | undefined;
export function sizeReport(folder = codeFolder) {
  if (folder === codeFolder && cached && cached.until > Date.now()) return cached.rows;
  const rows = measure(folder).catch(() => []);
  if (folder === codeFolder) cached = { until: Date.now() + 60000, rows };
  return rows;
}


const scanScript = fileURLToPath(new URL('../../scripts/scan-source-tidy.ts', import.meta.url));
type ScanRows = Awaited<ReturnType<typeof scanReport>>;
const scans = new WeakMap<ForemanStore, { until: number; pending?: Promise<ScanRows>; rows?: ScanRows }>();

async function scanReport(store: ForemanStore) {
  const project = (await store.listProjects()).find(project => project.id === 'foreman');
  const folder = await realpath(project?.repo ?? codeFolder).catch(() => undefined);
  const rows = await sizeReport(folder);
  const empty = rows.map(row => ({ ...row, findings: null as string[] | null, can_tidy: false }));
  if (!folder || !rows.length) return empty;
  try {
    const tree = await git(folder, ['ls-tree', '-r', '-z', 'HEAD', '--', 'src', 'scripts', 'test'], AbortSignal.timeout(5000));
    const files = tree.split('\0').flatMap(entry => {
      const match = /^100\d+ blob \w+\t((?:src|scripts|test)\/[^\n]+\.(?:js|ts|css|html))$/.exec(entry);
      return match && !looksSecret(match[1]) ? [match[1]] : [];
    });
    const { stdout } = await promisify(execFile)(process.execPath, [scanScript, folder,
      JSON.stringify({ files, targets: rows.map(row => row.file).filter(file => files.includes(file)) })],
    { cwd: folder, env: subscriptionEnvironment(), timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    const results = JSON.parse(stdout) as Record<string, string[]>;
    return rows.map(row => ({ ...row, findings: results[row.file] ?? null, can_tidy: Boolean(project) }));
  } catch {
    return empty;
  }
}

function scanState(store: ForemanStore) {
  const state = scans.get(store) ?? { until: 0 };
  scans.set(store, state);
  if (!state.pending && state.until <= Date.now()) {
    state.pending = scanReport(store).catch(() => []).then(rows => {
      state.rows = rows;
      state.until = Date.now() + 60000;
      state.pending = undefined;
      return rows;
    });
  }
  return state;
}

export function tidyReport(store: ForemanStore) {
  return scanState(store).rows;
}

function scanResults(store: ForemanStore) {
  const { pending, rows } = scanState(store);
  return pending ?? Promise.resolve(rows ?? []);
}

const automaticDeferred = new Error('Other Foreman work is waiting');
const titleFor = (file: string) => 'Tidy ' + file;
const isTidy = (task: Task) => task.project === 'foreman' && task.title.startsWith('Tidy ') &&
  task.request.startsWith('Machine source scan for ');
const openTidy = (task: Task) => isTidy(task) && !['done', 'cancelled'].includes(task.state);

const automaticNote = 'Filed automatically after the queue became idle.';

export function automaticTidyStart(task: Task) {
  return task.state === 'inbox' && isTidy(task) && task.request.endsWith(automaticNote);
}

export function sourceTidyWaits(task: Task, tasks: Task[], idle: () => boolean) {
  return automaticTidyStart(task) && (!idle() || queueBusy(tasks.filter(other => other.id !== task.id)));
}

function queueBusy(tasks: Task[]) {
  return tasks.some(task => task.trying?.running ||
    !task.backlog && ['inbox', 'planning', 'queued', 'running', 'checking', 'landing'].includes(task.state));
}

async function fileTask(store: ForemanStore, row: ScanRows[number], automatic: boolean, idle: () => boolean) {
  const title = titleFor(row.file);
  const request = `Machine source scan for ${row.file}.

Verify the findings below before editing. Remove unused code and merge duplicated blocks while preserving behavior. Keep existing tests passing unchanged, except related tests that directly reference removed code. Preserve entry points, dynamically loaded code and intentional duplication. Keep the change focused on this file and the code it shares.

${row.findings!.map(finding => '- ' + finding).join('\n')}${automatic ? '\n\n' + automaticNote : ''}`;
  return withLock(store.root + ':source-tidy', async () => {
    const tasks = await store.listTasks();
    const existing = tasks.find(task => openTidy(task) && task.title === title);
    if (existing) return existing;
    const blocked = (current: Task[]) => !idle() || queueBusy(current) || current.some(task =>
      openTidy(task) || isTidy(task) && task.title === title && Date.parse(task.created) >= Date.now() - 14 * 86400000);
    if (automatic && blocked(tasks)) return;
    return store.createTask('foreman', { title, request }, undefined, automatic ? current => {
      if (blocked(current)) throw automaticDeferred;
    } : undefined).catch(error => {
      if (error !== automaticDeferred) throw error;
      return undefined;
    });
  });
}

export async function requestTidy(store: ForemanStore, file: unknown) {
  const row = (await scanResults(store)).find(row => row.file === file && row.can_tidy && row.findings?.length);
  if (!row) throw new ForemanError('No tidy findings are available for this file. Refresh Machine and try again.', 409);
  return fileTask(store, row, false, () => true);
}

export class AutomaticSourceTidy {
  #next = 0;
  #running = false;

  poll(store: ForemanStore, tasks: Task[], idle: () => boolean) {
    if (this.#running || Date.now() < this.#next || !idle() || queueBusy(tasks) || tasks.some(openTidy)) return;
    this.#running = true;
    this.#next = Date.now() + 60000;
    return this.#run(store, idle).catch(() => {}).finally(() => { this.#running = false; });
  }

  async #run(store: ForemanStore, idle: () => boolean) {
    if (!(await store.listProjects()).some(project => project.id === 'foreman')) return;
    for (const row of await scanResults(store)) {
      if (!idle()) return;
      if (row.suggest && row.findings?.length && await fileTask(store, row, true, idle)) return;
    }
  }
}
