import { ownerCheckSteps } from '../core/owner-checks.ts';
import { access, mkdir, mkdtemp, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { aborted } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { forgetReferenceLinks } from '../core/shared.ts';
import { guardReferences } from './references.ts';
import { missing, safePath } from '../core/files.ts';
import { tryPort } from '../core/repositories.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Project, Task } from '../core/types.ts';
import { fileList } from '../core/validation.ts';
import { trackJob } from './job-needs.ts';
import { heldCommand, stopCommand } from './command.ts';
import { testPath } from './config.ts';
import { changedFilesFrom, git, workdir } from './git.ts';
import { prepareCopy } from './preparation.ts';
import { compareSpeed, dataPrint, type Baseline } from './page-speed.ts';
import { compareProblems } from './page-problems.ts';
import { pressActions, validActions, type PageActions } from './page-actions.ts';
import { openBrowser } from './devtools.ts';

export const PAGE_CHECK_RULES = { errors: { trial_since: '2026-11-28', blocks: false }, speed: { trial_since: '2026-11-28', blocks: false },
  actions: { trial_since: '2026-11-28', blocks: false } };

type PageCheck = NonNullable<Task['page_check']>;
type Side = 'before' | 'after';
const variants = [1280, 390].flatMap(width => (['light', 'dark'] as const).map(theme => ({ width, theme })));
type RouteTable = { pageFiles: Record<string, string>; pagePaths: Record<string, string>; ownScreenFiles: Record<string, boolean>; pageActions: PageActions };
const fallback: RouteTable = { pageFiles: {}, pagePaths: { home: '/', project: '/p/{project}', task: '/t/{task}' }, ownScreenFiles: {}, pageActions: {} };
const ownScreen = 'On your screen: On a test copy (Try it), inspect the changed page and confirm the drawing, animation or layout looks right on your display.';
const uiFile = (file: string) => !testPath(file) && /(?:^|\/)ui\/|\.(?:css|html|jsx|tsx|vue|svelte)$/i.test(file);
const localPath = (path: unknown): path is string => typeof path === 'string' && /^\/(?!\/)/.test(path) && !/[\\\x00-\x1f\x7f]/.test(path);

export async function readRouteTable(tree: string): Promise<RouteTable | undefined> {
  const file = await safePath(tree, 'src/ui/routes.js');
  const info = await stat(file).catch(error => { if (!missing(error)) throw error; });
  if (!info) return;
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid route table.');
  const source = await readFile(file, 'utf8');
  function literal(name: string, optional = false) {
    const match = new RegExp('^export const ' + name + ' = (\\{[\\s\\S]*?^\\});$', 'm').exec(source);
    if (!match && optional) return {};
    if (!match) throw new Error('Missing route table.');
    return JSON.parse(match[1]);
  }
  const pageFiles = literal('pageFiles'), pagePaths = literal('pagePaths'), ownScreenFiles = literal('ownScreenFiles');
  if (!fileList(Object.keys(pageFiles)) || !fileList(Object.keys(ownScreenFiles)) || !Object.keys(pagePaths).length ||
      !Object.entries(pagePaths).every(([name, path]) => /^[a-zA-Z0-9_-]{1,64}$/.test(name) && localPath(path)) ||
      !Object.values(pageFiles).every(name => typeof name === 'string' && Object.hasOwn(pagePaths, name)) ||
      !Object.values(ownScreenFiles).every(value => typeof value === 'boolean')) throw new Error('Invalid route table.');
  return { pageFiles, pagePaths, ownScreenFiles, pageActions: validActions(literal('pageActions', true), pagePaths) };
}

export function checkedPages(files: string[], requested?: string, table?: RouteTable): string[] {
  const ui = files.filter(uiFile);
  if (!ui.length) return [];
  if (!table) return [localPath(requested) ? requested : '/'];
  const pages = new Set(ui.filter(file => Object.hasOwn(table.pageFiles, file)).map(file => table.pageFiles[file]));
  if (!pages.size) for (const name of ['home', 'project', 'task']) if (Object.hasOwn(table.pagePaths, name)) pages.add(name);
  if (localPath(requested)) pages.add(Object.keys(table.pagePaths).find(name => table.pagePaths[name] === requested) ?? requested);
  return pages.size ? [...pages] : ['/'];
}

async function needsOwnScreen(task: Task, files: string[], table: RouteTable | undefined, signal: AbortSignal) {
  if (files.some(file => table?.ownScreenFiles[file] === true)) return true;
  const touches = async (paths: string[], pattern: string) => paths.length > 0 && !!await git(task.worktree!, [
    '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', '-G', pattern, task.base!, 'HEAD', '--', ...paths,
  ], signal);
  return await touches(files.filter(f => uiFile(f) && /\.css$/i.test(f)), '(^|[^[:alnum:]_-])(display|grid[-a-z]*|flex[-a-z]*|((row|column)-)?gap|(min-|max-)[a-z-]+|height|width|padding[-a-z]*|margin[-a-z]*|position|inset[-a-z]*|top|left|right|bottom|transform[-a-z]*|transition[-a-z]*|animation[-a-z]*|overflow[-a-z]*|aspect-ratio|contain)[[:space:]]*:|@keyframes') ||
    await touches(files.filter(uiFile), '<canvas|<svg|getContext[[:space:]]*[(]|requestAnimationFrame|ResizeObserver');
}

async function startServer(store: ForemanStore, project: Project, tree: string, command: string, temp: string, signal: AbortSignal) {
  const port = await tryPort();
  if (port === 4317) throw new Error('The demo needs a spare port.');
  const origin = 'http://127.0.0.1:' + port;
  const cwd = await workdir(tree, project.subdir);
  const data = await mkdtemp(join(temp, 'data-'));
  const home = await mkdtemp(join(temp, 'home-'));
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: temp, FOREMAN_PORT: String(port),
    FOREMAN_WORKER: 'off', FOREMAN_DATA: data, FOREMAN_CACHE: join(data, 'cache'), FOREMAN_DEMO_SIZE: 'large' };
  signal.throwIfAborted();
  const child = heldCommand(command.replaceAll('{port}', String(port)), cwd, env, true);
  trackJob(child, { store, project: project.id, kind: 'background' });
  let exited = false;
  child.once('error', () => { exited = true; });
  child.once('exit', () => { exited = true; });
  child.stdout.resume(); child.stderr.resume();
  child.stdin.end('start\n');
  const stop = async () => { if (child.pid) await stopCommand(child.pid, 1000); };
  const ready = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
  try {
    while (!exited && !ready.aborted) {
      const response = await fetch(origin, { signal: AbortSignal.any([ready, AbortSignal.timeout(1000)]), redirect: 'manual' }).catch(() => undefined);
      await response?.body?.cancel();
      if (response?.status === 200 && !exited) return { origin, stop, env };
      await delay(150, undefined, { signal: ready });
    }
  } catch { /* Stop the group even if a readiness probe was cancelled. */ }
  await stop();
  throw new Error('The demo did not start serving its home page.');
}

type Browser = Awaited<ReturnType<typeof openBrowser>>;
type Demo = { tree: string; tasks(): Promise<Parameters<typeof dataPrint>[0]>; press?: Browser['press'] } & Pick<Browser, 'capture' | 'problems' | 'speed'>;
export type WithDemo = (store: ForemanStore, project: Project, task: Task, command: string, side: Side, temp: string,
  signal: AbortSignal, visit: (demo: Demo) => Promise<void>) => Promise<void>;

const withDemo: WithDemo = async (store, project, task, command, side, temp, signal, visit) => {
  const tree = join(temp, side);
  const ref = side === 'before' ? task.base! : await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
  let registered = false;
  try {
    await git(project.repo, ['worktree', 'add', '--detach', tree, ref], signal);
    registered = true;
    await prepareCopy(store, project, tree, { base: ref, signal, pageCheckState: join(temp, 'preparation') });
    const browsers = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/opt/homebrew/bin/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'];
    const browser = (await Promise.all(browsers.map(async path => await access(path, constants.X_OK).then(() => path, () => undefined)))).find(Boolean);
    if (!browser) throw new Error('Google Chrome or Chromium is needed to take screenshots.');
    await guardReferences(project, async () => {
      const server = await startServer(store, project, tree, command, temp, signal);
      try {
        const profile = await mkdtemp(join(temp, 'browser-'));
        const session = await openBrowser(browser, server.origin, profile,
          { cwd: temp, env: server.env, job: { store, project: project.id, kind: 'background' }, signal });
        try {
          await visit({ tree, capture: session.capture, speed: session.speed, problems: session.problems, press: session.press,
            async tasks() {
              const response = await fetch(server.origin + '/api/tasks', { signal, redirect: 'error' });
              if (!response.ok) throw new Error('The demo could not list its open tasks.');
              return (await response.json()).tasks;
            },
          });
        } finally { await session.close(); }
      } finally { await server.stop(); }
    });
  } finally {
    // Unregister the disposable checkout even when the check's deadline or task signal expired.
    const actual = registered ? await realpath(tree) : tree;
    await git(project.repo, ['worktree', 'remove', '--force', tree], AbortSignal.timeout(10000)).catch(error => { if (registered) throw error; });
    if (registered) await forgetReferenceLinks(store, project.id, actual);
  }
};

async function capturePages(store: ForemanStore, task: Task, side: Side, demo: Demo, table: RouteTable | undefined, check: PageCheck, signal: AbortSignal, newPages?: Set<string>) {
  const pattern = (page: string) => table && Object.hasOwn(table.pagePaths, page) ? table.pagePaths[page] : page;
  const idle = await demo.speed();
  const tasks = await demo.tasks().catch(() => undefined);
  const baseline = { newPages: new Set(newPages), idle_frames: idle?.frames, data: Array.isArray(tasks) ? dataPrint(tasks) : undefined };
  let ids: { project: string; id: string } | undefined;
  if (check.pages.some(page => /\{(project|task)\}/.test(pattern(page)))) {
    ids = tasks?.find(t => t.project === 'atlas') ?? tasks?.[0];
    if (!ids?.project || !ids.id) throw new Error('The demo needs an open task to check these pages.');
  }
  const prior = side === 'before' && table ? await readRouteTable(demo.tree).catch(() => undefined) : undefined;
  for (const [index, page] of check.pages.entries()) {
    const path = pattern(page).replaceAll('{project}', encodeURIComponent(ids?.project ?? '')).replaceAll('{task}', encodeURIComponent(ids?.id ?? ''));
    for (const { width, theme } of variants) {
      signal.throwIfAborted();
      const stem = 'page-' + (localPath(page) ? 'path.' + index : page) + '-' + width + '-' + theme + '-' + side;
      let name = stem + '.png';
      // An owner attachment can happen to share the generated name.
      for (let n = 2; task.attachments.some(a => a.name === name) && !task.page_check?.screenshots.some(s => s.name === name); n++) name = stem + '-' + n + '.png';
      const image = await demo.capture(path, width, theme);
      if (!image.length) throw new Error('The browser returned an empty screenshot.');
      signal.throwIfAborted();
      await store.writeAttachment(task.id, { name, base64: image.toString('base64') });
      // A retry can fail earlier than the first attempt. Keep any images it did not replace.
      const previous = check.screenshots.findIndex(s => s.page === page && s.side === side && s.width === width && s.theme === theme);
      const screenshot = { page, path, side, name, width, theme };
      if (previous < 0) check.screenshots.push(screenshot);
      else check.screenshots[previous] = screenshot;
      if (width === 1280 && theme === 'light' && idle) {
        const timing = await demo.speed();
        if (timing) check.speed!.push({ page, side, ...timing, idle_frames: idle.frames, data: baseline.data });
      }
    }
    for (const problem of demo.problems()) check.problems!.push({ ...problem, side, page });
    if (side === 'before' && table && !localPath(page)) {
      const modules = Object.keys(table.pageFiles).filter(file => table.pageFiles[file] === page);
      const newPage = prior ? !Object.hasOwn(prior.pagePaths, page) : modules.length && !(await Promise.all(
        modules.map(async file => access(await safePath(demo.tree, file)).then(() => true, () => false)))).some(Boolean);
      const note = 'New page: no before for ' + path + '. The base image shows its missing-page view.';
      if (newPage) {
        baseline.newPages.add(page);
        check.speed = check.speed!.filter(s => s.page !== page || s.side !== side);
        if (!check.notes.includes(note)) check.notes.push(note);
      }
    }
  }
  if (table) await pressActions(check, side, demo, table.pageActions, baseline);
  return baseline;
}

export async function runPageCheck(store: ForemanStore, project: Project, task: Task, taskSignal: AbortSignal, open: WithDemo = withDemo) {
  const start = Date.now(), baseMs = 90_000, perPagePerCopyMs = 25_000, capMs = 360_000;
  const deadline = new AbortController();
  const signal = AbortSignal.any([taskSignal, deadline.signal]);
  const expire = () => deadline.abort(new Error('the deadline expired.'));
  let end = start + baseMs;
  let timer = setTimeout(expire, baseMs).unref();
  const check: PageCheck = { at: new Date().toISOString(), pages: [], screenshots: [], notes: [], incomplete: false,
    unchecked: [], problems: [], speed: [], own_screen: false, would_block: [], verdicts: {} };
  async function inspect() {
    signal.throwIfAborted();
    const files = await changedFilesFrom(task, task.base!, '', signal);
    if (!files.some(uiFile)) return;
    const table = await readRouteTable(task.worktree!).catch(() => {
      check.notes.push('The route table in src/ui/routes.js could not be read.');
      return fallback;
    });
    check.pages = checkedPages(files, task.worker?.result?.screenshot_path, table);
    signal.throwIfAborted();
    end = start + Math.min(capMs, baseMs + check.pages.length * 2 * perPagePerCopyMs);
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, end - Date.now())).unref();
    check.own_screen = await needsOwnScreen(task, files, table, signal);
    const command = project.try?.find(target => target.full.includes('{port}'))?.full;
    if (!command) throw new Error('This project needs a Try it command that serves pages on {port}.');
    const root = await store.path('cache', 'page-check', task.id);
    await mkdir(root, { recursive: true });
    const baselines: Record<Side, Baseline> = { before: {}, after: {} };
    const attempt = async () => {
      signal.throwIfAborted();
      const temp = await mkdtemp(join(root, 'run-'));
      try {
        for (const side of ['before', 'after'] as const) {
          check.problems = check.problems!.filter(p => p.side !== side);
          check.speed = check.speed!.filter(s => s.side !== side);
          await open(store, project, task, command, side, temp, signal, async demo => {
            baselines[side] = await capturePages(store, task, side, demo, table, check, signal, side === 'after' ? baselines.before.newPages : undefined);
          });
        }
      } finally { await rm(temp, { recursive: true, force: true }); }
    };
    try {
      await attempt().catch(error => {
        if (signal.aborted || end - Date.now() < 20000) throw error;
        return attempt();
      });
      signal.throwIfAborted();
    } finally { await rmdir(root).catch(error => { if (!missing(error) && error.code !== 'ENOTEMPTY') throw error; }); }
    compareProblems(check);
    compareSpeed(check, baselines.before, baselines.after);
    return check;
  }
  try {
    // Preparation can be waiting on another job's cache lock. Its own finally
    // cleans up the checkout; Verify can return as soon as this budget expires.
    return await Promise.race([inspect(), aborted(signal, check).then((): never => { throw signal.reason; })]);
  } catch (error) {
    taskSignal.throwIfAborted();
    check.incomplete = true;
    const complete = (page: string, side: Side) => variants.every(({ width, theme }) =>
      check.screenshots.some(s => s.page === page && s.side === side && s.width === width && s.theme === theme));
    check.unchecked = check.pages.filter(page => !complete(page, 'before') || !complete(page, 'after'));
    const reason = deadline.signal.aborted ? 'The deadline expired.' : error instanceof Error ? error.message.split('\n')[0].slice(0, 400) : 'Capture failed.';
    const unfinished = check.unchecked.length ? 'these pages were not checked: ' + check.unchecked.join(', ') + '. ' : '';
    check.notes.push(check.screenshots.length
      ? 'Page check did not finish: ' + unfinished + reason
      : 'Page check could not run: ' + reason);
  } finally {
    clearTimeout(timer);
    check.duration_ms = Math.max(0, Date.now() - start);
  }
  taskSignal.throwIfAborted();
  return structuredClone(check);
}

export function savePageCheck(task: Task, check?: PageCheck) {
  const steps = (task.check_steps ?? []).filter(step => step !== ownScreen);
  return { ...task, page_check: check, check_steps: check?.own_screen && !steps.some(step => step.startsWith('On your screen:')) ? ownerCheckSteps([...steps.slice(0, 2), ownScreen]) : steps };
}
