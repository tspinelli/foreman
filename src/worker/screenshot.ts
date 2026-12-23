import { commandCleanup } from './process-cleanup.ts';
import { ownerCheckSteps } from '../core/owner-checks.ts';
import { pageLayoutStop } from '../core/stuck-reasons.ts';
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
import type { Gate, Project, Task } from '../core/types.ts';
import { fileList } from '../core/validation.ts';
import { trackJob } from './job-needs.ts';
import { heldCommand } from './command.ts';
import { testPath } from './config.ts';
import { changedFilesFrom, git, workdir } from './git.ts';
import { prepareCopy } from './preparation.ts';
import { compareSpeed, dataPrint, type Baseline } from './page-speed.ts';
import { compareProblems } from './page-problems.ts';
import { pressActions, validActions, type PageActions } from './page-actions.ts';
import { openBrowser, PageStillLoading } from './devtools.ts';
import { comparePng, compareViews } from './page-diff.ts';
import { compareLayout, layoutDetail, layoutFixPrompt, type LayoutView } from './page-layout.ts';

export const PAGE_CHECK_RULES = { errors: { trial_since: '2026-11-28', blocks: false }, speed: { trial_since: '2026-11-28', blocks: false },
  actions: { trial_since: '2026-11-28', blocks: false } };

type PageCheck = NonNullable<Task['page_check']>;
type Side = 'before' | 'after';
type Captures = { screenshots: PageCheck['screenshots']; layout: Record<Side, LayoutView[]>; notes: string[] };
const variants = [1280, 390, 768, 1920].flatMap(width => (['light', 'dark'] as const).map(theme => ({ width, theme })));
type RouteTable = { pageFiles: Record<string, string>; pagePaths: Record<string, string>; ownScreenFiles: Record<string, boolean>; pageActions: PageActions };
const fallback: RouteTable = { pageFiles: {}, pagePaths: { home: '/', project: '/p/{project}', task: '/t/{task}' }, ownScreenFiles: {}, pageActions: {} };
const ownScreen = 'On your screen: On a test copy (Try it), inspect the changed page and confirm the drawing, animation or layout looks right on your display.';
const uiFile = (file: string) => !testPath(file) && /(?:^|\/)ui\/|\.(?:css|scss|sass|less|styl|html|jsx|tsx|vue|svelte)$/i.test(file);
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

async function startServer(store: ForemanStore, project: Project, task: Task, tree: string, command: string, temp: string, signal: AbortSignal, fixedNow: number) {
  const port = await tryPort();
  if (port === 4317) throw new Error('The demo needs a spare port.');
  const origin = 'http://127.0.0.1:' + port;
  const cwd = await workdir(tree, project.subdir);
  const data = await mkdtemp(join(temp, 'data-'));
  const home = await mkdtemp(join(temp, 'home-'));
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: temp, FOREMAN_PORT: String(port),
    FOREMAN_WORKER: 'off', FOREMAN_DATA: data, FOREMAN_CACHE: join(data, 'cache'), FOREMAN_DEMO_SIZE: 'large' };
  signal.throwIfAborted();
  const cleanup = await commandCleanup({ store, root: tree, log: async line => {
    store.changes.emit('warning', line);
    await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'process-cleanup', text: line, data: {} });
  } });
  const child = heldCommand(command.replaceAll('{port}', String(port)), cwd, {
    ...env, FOREMAN_FIXED_NOW: String(fixedNow), TZ: 'UTC', NODE_OPTIONS: '--import=' + new URL('./page-clock.ts', import.meta.url).href,
  }, true, cleanup);
  trackJob(child, { store, project: project.id, kind: 'background' });
  let exited = false;
  child.once('error', () => { exited = true; });
  child.once('exit', () => { exited = true; });
  child.stdout.resume(); child.stderr.resume();
  const stop = () => child.owned!.stop();
  try {
    await child.owned!.ready;
    signal.throwIfAborted();
    child.stdin.end('start\n');
  } catch (error) { await stop(); throw error; }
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
type Demo = { tree: string; tasks(): Promise<Parameters<typeof dataPrint>[0]>; press?: Browser['press']; layout?: Browser['layout'] } & Pick<Browser, 'capture' | 'problems' | 'speed'>;
export type WithDemo = (store: ForemanStore, project: Project, task: Task, command: string, side: Side, temp: string,
  signal: AbortSignal, visit: (demo: Demo) => Promise<void>, fixedNow: number) => Promise<void>;

const withDemo: WithDemo = async (store, project, task, command, side, temp, signal, visit, fixedNow) => {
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
      const server = await startServer(store, project, task, tree, command, temp, signal, fixedNow);
      try {
        const profile = await mkdtemp(join(temp, 'browser-'));
        const session = await openBrowser(browser, server.origin, profile,
          { cwd: temp, env: server.env, job: { store, project: project.id, kind: 'background' }, signal }, undefined, fixedNow);
        try {
          await visit({ tree, capture: session.capture, layout: session.layout, speed: session.speed, problems: session.problems, press: session.press,
            async tasks() {
              const response = await fetch(server.origin + '/api/tasks', { signal, redirect: 'error' });
              if (!response.ok) throw new Error('The demo could not list its open tasks.');
              return (await response.json() as { tasks: Parameters<typeof dataPrint>[0] }).tasks;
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

async function capturePages(store: ForemanStore, task: Task, side: Side, demo: Demo, table: RouteTable | undefined, check: PageCheck, captures: Captures, signal: AbortSignal, newPages: Set<string>) {
  const pattern = (page: string) => table && Object.hasOwn(table.pagePaths, page) ? table.pagePaths[page] : page;
  const idle = task.review_risk?.level === 'low' ? undefined : await demo.speed();
  const tasks = await demo.tasks().catch(() => undefined);
  const baseline = { newPages, idle_frames: idle?.frames, data: Array.isArray(tasks) ? dataPrint(tasks) : undefined };
  let ids: { project: string; id: string } | undefined;
  if (check.pages.some(page => /\{(project|task)\}/.test(pattern(page)))) {
    ids = tasks?.find(t => t.project === 'atlas') ?? tasks?.[0];
    if (!ids?.project || !ids.id) throw new Error('The demo needs an open task to check these pages.');
  }
  const prior = side === 'before' && table ? await readRouteTable(demo.tree).catch(() => undefined) : undefined;
  const unavailable = new Set<string>();
  for (const [index, page] of check.pages.entries()) {
    const path = pattern(page).replaceAll('{project}', encodeURIComponent(ids?.project ?? '')).replaceAll('{task}', encodeURIComponent(ids?.id ?? ''));
    if (side === 'before' && table && !localPath(page)) {
      const modules = Object.keys(table.pageFiles).filter(file => table.pageFiles[file] === page);
      const newPage = prior ? !Object.hasOwn(prior.pagePaths, page) : modules.length && !(await Promise.all(
        modules.map(async file => access(await safePath(demo.tree, file)).then(() => true, () => false)))).some(Boolean);
      if (newPage) {
        newPages.add(page);
        const note = 'New page: no before for ' + path + '. The base image shows its missing-page view.';
        if (!check.notes.includes(note)) check.notes.push(note);
      }
    }
    const capture = async (width: number, theme: 'light' | 'dark') => {
      try { return await demo.capture(path, width, theme); }
      catch (error) {
        if (!(error instanceof PageStillLoading)) throw error;
        unavailable.add(page);
        check.incomplete = true;
        if (!check.unchecked.includes(page)) check.unchecked.push(page);
        captures.notes.push(`Page check did not finish: could not check ${path} on the ${side === 'before' ? 'base' : 'task'} copy. ${error.message}`);
      }
    };
    for (const { width, theme } of variants) {
      signal.throwIfAborted();
      const stem = 'page-' + (localPath(page) ? 'path.' + index : page) + '-' + width + '-' + theme + '-' + side;
      let name = stem + '.png';
      // An owner attachment can happen to share the generated name.
      for (let n = 2; task.attachments.some(a => a.name === name) && !task.page_check?.screenshots.some(s => s.name === name); n++) name = stem + '-' + n + '.png';
      const image = await capture(width, theme);
      if (!image) break;
      if (!image.length) throw new Error('The browser returned an empty screenshot.');
      signal.throwIfAborted();
      await store.writeAttachment(task.id, { name, base64: image.toString('base64') });
      const failures = demo.layout?.();
      if (failures) captures.layout[side].push({ page, path, width, theme, failures });
      else if (demo.layout && side === 'after') captures.notes.push(`Layout could not be checked for ${path} at ${width} wide, ${theme}.`);
      // Keep evidence from earlier attempts visible, but compare only this attempt's images.
      const previous = check.screenshots.findIndex(s => s.page === page && s.side === side && s.width === width && s.theme === theme);
      const screenshot = { page, path, side, name, width, theme };
      captures.screenshots.push(screenshot);
      if (previous < 0) check.screenshots.push(screenshot);
      else check.screenshots[previous] = screenshot;
      if (width === 1280 && theme === 'light' && idle && !(side === 'before' && baseline.newPages.has(page))) {
        const timing = await demo.speed();
        if (timing) check.speed!.push({ page, side, ...timing, idle_frames: idle.frames, data: baseline.data });
      }
      if (side === 'before' && index === 0 && width === 1280 && theme === 'light') {
        const repeated = await capture(width, theme);
        if (!repeated) break;
        try {
          const { changed, regions } = comparePng(image, repeated);
          if (changed) captures.notes.push(`Captures were not stable for ${path} at 1280 wide, light. Changed regions: ` + regions.map(r =>
            `from ${r.x.toFixed(1)}% left and ${r.y.toFixed(1)}% top, ${r.width.toFixed(1)}% wide by ${r.height.toFixed(1)}% high`).join('; ') + '.');
        } catch { captures.notes.push(`Could not compare the two base captures for ${path} at 1280 wide, light.`); }
      }
    }
    for (const problem of demo.problems()) check.problems!.push({ ...problem, side, page });
  }
  if (side === 'before' && newPages.size && demo.layout) {
    // A missing route may render without the site's header. Sample the base home page for shared layout.
    const path = prior?.pagePaths.home ?? '/';
    for (const { width, theme } of variants) {
      signal.throwIfAborted();
      if (captures.layout.before.some(view => view.path === path && view.width === width && view.theme === theme)) continue;
      try {
        await demo.capture(path, width, theme);
        const failures = demo.layout();
        if (failures) captures.layout.before.push({ page: 'home', path, width, theme, failures });
      } catch { signal.throwIfAborted(); }
    }
    demo.problems();
  }
  if (table) await pressActions(check, side, demo, table.pageActions, { newPages, unavailable });
  return baseline;
}

function layoutRounds(task: Task) {
  return task.gates?.find(g => g.key === 'layout')?.rounds || (task.worker?.layout_fix ? 1 : 0);
}

export async function runPageCheck(store: ForemanStore, project: Project, task: Task, taskSignal: AbortSignal, open: WithDemo = withDemo) {
  const start = Date.now(), baseMs = 90_000, perPagePerCopyMs = 40_000, capMs = 480_000;
  const fixedNow = Math.floor(start / 60_000) * 60_000;
  const deadline = new AbortController();
  const signal = AbortSignal.any([taskSignal, deadline.signal]);
  const expire = () => deadline.abort(new Error('the deadline expired.'));
  let end = start + baseMs;
  let timer = setTimeout(expire, baseMs).unref();
  const check: PageCheck = { at: new Date().toISOString(), pages: [], screenshots: [], notes: [], incomplete: false,
    unchecked: [], problems: [], speed: [], own_screen: false, would_block: [], verdicts: {} };
  const baselines: Record<Side, Baseline> = { before: {}, after: {} };
  const emptyCaptures = (): Captures => ({ screenshots: [], layout: { before: [], after: [] }, notes: [] });
  let captures = emptyCaptures();
  const saveLayout = () => {
    if (captures.layout.after.length) check.layout = compareLayout(captures.layout.before, captures.layout.after, baselines.before.newPages ?? new Set());
  };
  async function saveViews() {
    const { views, unreadable } = await compareViews(captures.screenshots, name => store.readAttachment(task.id, name), signal);
    signal.throwIfAborted();
    check.views = views;
    if (unreadable) check.notes.push(`Could not compare ${unreadable} screenshot ${unreadable === 1 ? 'pair' : 'pairs'} pixel by pixel.`);
  }
  async function inspect() {
    signal.throwIfAborted();
    const files = await changedFilesFrom(task, task.base!, '', signal);
    if (!files.some(uiFile)) return;
    const table = await readRouteTable(task.worktree!).catch(() => {
      check.notes.push('The route table in src/ui/routes.js could not be read.');
      return fallback;
    });
    check.pages = checkedPages(files, task.worker?.result?.screenshot_path, table);
    if (layoutRounds(task) && task.page_check?.layout?.added.length) {
      // Keep route names so each demo can substitute its own project and task IDs.
      const failed = new Set(task.page_check.layout.added.map(f => f.page));
      for (const { side, path, page } of task.page_check.screenshots) {
        if (side !== 'after' || !failed.has(path) || !localPath(path)) continue;
        const previous = table && Object.hasOwn(table.pagePaths, page) ? page : path;
        if (!check.pages.includes(previous)) check.pages.push(previous);
      }
    }
    signal.throwIfAborted();
    end = start + Math.min(capMs, baseMs + check.pages.length * 2 * perPagePerCopyMs);
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, end - Date.now())).unref();
    check.own_screen = await needsOwnScreen(task, files, table, signal);
    const command = project.try?.find(target => target.full.includes('{port}'))?.full;
    if (!command) throw new Error('This project needs a Try it command that serves pages on {port}.');
    const root = await store.path('cache', 'page-check', task.id);
    await mkdir(root, { recursive: true });
    const attempt = async () => {
      signal.throwIfAborted();
      captures = emptyCaptures();
      check.incomplete = false;
      check.unchecked = [];
      const newPages = new Set<string>();
      baselines.before = { newPages };
      baselines.after = {};
      const temp = await mkdtemp(join(root, 'run-'));
      try {
        let failed = false, firstError: unknown;
        for (const side of ['before', 'after'] as const) {
          signal.throwIfAborted();
          check.problems = check.problems!.filter(p => p.side !== side);
          check.speed = check.speed!.filter(s => s.side !== side);
          try {
            await open(store, project, task, command, side, temp, signal, async demo => {
              baselines[side] = await capturePages(store, task, side, demo, table, check, captures, signal, newPages);
            }, fixedNow);
          } catch (error) {
            if (!failed) firstError = error;
            failed = true;
          }
        }
        if (failed) throw firstError;
      } finally { await rm(temp, { recursive: true, force: true }); }
    };
    try {
      await attempt().catch(error => {
        if (signal.aborted || end - Date.now() < 20000) throw error;
        return attempt();
      });
      signal.throwIfAborted();
    } finally { await rmdir(root).catch(error => { if (!missing(error) && error.code !== 'ENOTEMPTY') throw error; }); }
    if (task.review_risk?.level !== 'low') {
      compareProblems(check);
      compareSpeed(check, baselines.before, baselines.after);
    }
    if (baselines.before.data && baselines.after.data && baselines.before.data !== baselines.after.data &&
        !check.notes.includes('Speed not compared: the two copies hold different data.'))
      check.notes.push('The two demo copies hold different task data, which can change the screenshots.');
    await saveViews();
    saveLayout();
    check.notes.push(...captures.notes);
    return check;
  }
  try {
    // Preparation can be waiting on another job's cache lock. Its own finally
    // cleans up the checkout; Verify can return as soon as this budget expires.
    return await Promise.race([inspect(), aborted(signal, check).then((): never => { throw signal.reason; })]);
  } catch (error) {
    taskSignal.throwIfAborted();
    check.incomplete = true;
    delete check.views;
    saveLayout();
    check.notes.push(...captures.notes);
    const complete = (page: string, side: Side) => variants.every(({ width, theme }) =>
      captures.screenshots.some(s => s.page === page && s.side === side && s.width === width && s.theme === theme));
    check.unchecked = check.pages.filter(page => check.unchecked.includes(page) || !complete(page, 'before') || !complete(page, 'after'));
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

function savePageCheck(task: Task, check?: PageCheck) {
  const steps = (task.check_steps ?? []).filter(step => step !== ownScreen);
  const proof = steps.find(step => step.startsWith('Proof:'));
  return { ...task, page_check: check, check_steps: check?.own_screen && !steps.some(step => step.startsWith('On your screen:'))
    ? ownerCheckSteps([...steps.slice(0, proof ? 3 : 2), ownScreen]) : steps };
}

export async function checkPages(store: ForemanStore, project: Project, task: Task, signal: AbortSignal,
  save: (update: (task: Task) => Task) => Promise<Task>, event: (note: string) => Promise<unknown>, open?: WithDemo) {
  const check = task.review_risk?.level === 'low' && !task.review_risk.style
    ? undefined : await runPageCheck(store, project, task, signal, open);
  const existing = check?.layout?.existing ?? [];
  const added = check?.layout?.added ?? [];
  if (check && existing.length) {
    check.notes.push(...existing.slice(0, 20).map(f => 'Already there before this change: ' + layoutDetail(f)));
    if (existing.length > 20) check.notes.push(`and ${existing.length - 20} more, all listed under Already there before this change on the Page check.`);
  }
  const count = `${added.length} new layout problem${added.length === 1 ? '' : 's'}`;
  const incompleteNote = check?.notes.findLast(note => /^(?:Page check could not run|Page check did not finish)/.test(note));
  let gate: Gate | undefined, stop: string | undefined;
  if (check?.layout && !check.incomplete) {
    gate = { key: 'layout', name: 'Page layout', why: 'Checks the changed pages against the base copy.', rounds: 0,
      status: added.length ? 'failed' : 'passed', detail: added.length
        ? `${added.length} new problems: ${added.slice(0, 20).map(layoutDetail).join('\n')}`
        : `No new problems (${existing.length} were already there before this change).` };
    if (added.length) stop = `${pageLayoutStop} ${count}. First: ${layoutDetail(added[0])}`;
  } else if (check?.incomplete) {
    gate = { key: 'layout', name: 'Page layout', why: 'Checks the changed pages against the base copy.', rounds: 0,
      status: 'skipped', detail: `Warning: ${incompleteNote ?? 'The page check did not finish.'} The changed pages were not fully checked. Check them in Try it.` };
  }
  if (check || task.page_check || task.gates?.some(g => g.key === 'layout')) task = await save(current => {
    if (gate) gate.rounds = layoutRounds(current);
    if (stop && gate?.rounds === 0 && current.worker && !current.worker.landing_fix) {
      current.worker.pending_fix = { kind: 'check', gate: 'layout', extra: layoutFixPrompt(added),
        weak_before: current.test_weakening?.map(f => f.key) ?? [] };
    }
    const gates = current.gates?.filter(g => g.key !== 'layout') ?? [];
    return { ...savePageCheck(current, check), gates: gate ? [...gates, gate] : gates };
  });
  if (check) await event(stop ?? incompleteNote ??
    check.notes.at(-1) ?? 'Captured the changed pages on both copies.');
  return { task, stop };
}
