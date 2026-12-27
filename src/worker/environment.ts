import { execFile } from 'node:child_process';
import { access, glob, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ensureWorktree, workdir } from './git.ts';
import { launchNode } from '../core/node-runtime.ts';
import { storyProject } from '../core/types.ts';
import { ForemanError, type Agent, type ForemanStore, type Project, type Task } from '../core/index.ts';
import { checkEnvironment, serverFailure } from './busy-port.ts';
import { type CleanupOptions, portListeners } from './process-cleanup.ts';
import { Paused } from './verify-jobs.ts';
import { type Executable, runProcess, subscriptionEnvironment } from './runner.ts';
import type { CheckSandbox } from './check-sandbox.ts';

type Issue = Omit<NonNullable<NonNullable<Task['worker']>['environment']>, 'until'>;
export class Environment extends Paused {
  readonly kind = 'environment';
  issue: Issue;
  constructor(issue: Issue) {
    super('Waiting on the Mac: ' + issue.message);
    this.issue = issue;
  }
}

const node = (node?: string) => new Environment({ node, message: 'Foreman cannot run Node. Restore Node 26 and restart Foreman.' });
const tool = (tool: string) => new Environment({ tool, message: 'A Foreman tool could not start. Check Node 26 and restart Foreman.' });
const folderMissing = (folder: string) => new Environment({ folder, message: 'The task folder is missing. Restore the folder or reconnect its drive.' });
const busy = (port?: number) => new Environment({ port, message: (port ? 'Port ' + port : 'A required port') + ' is busy. Stop the server using it.' });
const browser = (name: string, path?: string) => new Environment({
  browser: name, path, message: 'Playwright is missing ' + (path?.match(/(?:chromium(?:_headless_shell)?|webkit|firefox)-\d+/)?.[0] ?? name) +
    '. Run ./node_modules/.bin/playwright install ' + name + ' in the project.',
});

export function signature(output: string, supplied: string[] = [], cwd = process.cwd()) {
  const missing = /Executable doesn't exist at (.*ms-playwright[\\/](chromium|webkit|firefox)[^\r\n]*)/i.exec(output);
  if (missing) return browser(missing[2].toLowerCase(), missing[1].split(/["\x1b]/)[0].trim());
  for (const match of output.matchAll(/\bspawn ([^\r\n]+?) ENOENT|(?:^|\s)(\S+): (?:No such file or directory|not found)/gi)) {
    const path = match[1] || match[2];
    if (path === 'node' || path === process.execPath || path === launchNode || path === process.argv0) return node(path);
    if (supplied.includes(path)) return new Environment({
      path: path.includes('/') ? resolve(cwd, path) : path,
      message: 'Foreman cannot run ' + path + '. Restore the program or check its configured path.',
    });
  }
  const startup = serverFailure(output);
  if (startup?.busy && startup.port) return busy(startup.port);
}

async function unavailable(issue: Issue) {
  if (issue.port) return (await portListeners(issue.port)).length > 0;
  const path = issue.node || issue.path;
  if (path && !path.includes('/')) {
    const paths = (subscriptionEnvironment().PATH ?? '').split(':').filter(Boolean);
    return !(await Promise.all(paths.map(dir => access(join(dir, path), 1).then(() => true, () => false)))).some(Boolean);
  }
  return path && await access(path, 1).then(() => false, () => true);
}

export async function environmentFailure(output: string, supplied: string[] = [], cwd = process.cwd(), candidate = signature(output, supplied, cwd)) {
  if (!candidate || !await unavailable(candidate.issue)) return;
  // A restarted Foreman can supply a new Node location after an upgrade.
  return candidate.issue.node === process.execPath ? node() : candidate;
}

export function repeated(task: Task, error: Environment) {
  return task.worker?.environment_retry === error.issue.message;
}

export function clearEnvironmentRetry(task: Task) {
  delete task.worker?.environment_retry;
  return task;
}

const cache = new Map<string, { until: number; job: Promise<void> }>();
async function cached(key: string, check: () => Promise<void>) {
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const saved = cache.get(key);
  if (saved) return saved.job;
  const job = check();
  cache.set(key, { until: now + 10_000, job });
  try { await job; } catch (error) { cache.delete(key); throw error; }
}

type Tool = { command: string; args: string[] };
const execute = promisify(execFile);
// Keep executable arguments in memory only. After restart the next step rebuilds its tools before running.
const probes = new Map<string, () => Promise<void>>();
async function handshake(cwd: string, server: Tool, id = crypto.randomUUID()) {
  const job = execute(server.command, server.args, { cwd, timeout: 5000, env: subscriptionEnvironment() });
  job.child.stdin?.on('error', () => {});
  job.child.stdin?.end('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"Foreman","version":"1"}}}\n');
  try {
    const reply = JSON.parse((await job).stdout);
    if (reply.id !== 1 || !reply.result?.serverInfo) throw new Error();
  } catch {
    probes.set(id, () => handshake(cwd, server, id));
    throw tool(id);
  }
  probes.delete(id);
}

export async function verifyToolFailure(output: string, cwd: string, servers: (Tool | undefined)[]) {
  if (!/git history tool did not start|(?:foreman_(?:git|files|sqlite)|research_files).*?(?:failed to start|initialization failed|handshak.*failed)/i.test(output)) return;
  for (const server of servers) if (server) await handshake(cwd, server);
}

// Read the installed package and config in a child, never import project code into Foreman.
const inspectBrowsers = `
(async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  let pw;
  try { pw = require('@playwright/test'); } catch { pw = require('playwright'); }
  const [mode, config, ...names] = process.argv.slice(1);
  let projects, servers;
  try {
    const loader = require('playwright/lib/common/configLoader');
    const loaded = await loader.loadConfigFromFile(config || undefined);
    projects = loaded.config.projects;
    servers = loaded.webServers;
  } catch {
    const file = config || ['ts','js','mts','mjs','cts','cjs'].map(ext => 'playwright.config.' + ext).find(f => fs.existsSync(f));
    const data = file ? (await import(require('node:url').pathToFileURL(path.resolve(file)).href)).default : {};
    projects = (data.projects || [{}]).map(p => ({ name: p.name, use: { ...data.use, ...p.use } }));
    servers = [data.webServer || []].flat();
  }
  const paths = [];
  for (const {name: project, use} of mode === 'ports' ? [] : projects) {
    if (names.length && !names.includes(project)) continue;
    const name = use.browserName || use.defaultBrowserType || 'chromium';
    if (!['chromium','webkit','firefox'].includes(name) || use.launchOptions?.executablePath || use.connectOptions || use.channel && use.channel !== 'chromium') continue;
    let file = pw[name].executablePath();
    if (name === 'chromium' && !use.channel && use.headless !== false) {
      try { file = require('playwright-core/lib/server/registry/index').registry.findExecutable('chromium-headless-shell').executablePath(); } catch {}
    }
    paths.push([name, file]);
  }
  const ports = (servers || []).filter(s => mode === 'ports' || !s.reuseExistingServer).map(s => s.port || (s.url && new URL(s.url).port));
  console.log('FOREMAN_CHECK ' + JSON.stringify({ paths, ports }));
})().catch(() => process.exitCode = 1)`;

const usesPlaywright = (folder: string) => readFile(join(folder, 'package.json'), 'utf8').then(JSON.parse)
  .then(pkg => ['dependencies', 'devDependencies', 'optionalDependencies'].some(key => pkg?.[key]?.['@playwright/test'] || pkg?.[key]?.playwright), () => false);
const configFlag = (text: string) => /(?:^|\s)(?:--config|-c)[= ](["']?)([\w./-]+)\1(?=\s|$|[;&|])/.exec(text)?.[2];

export async function requirements(cwd: string, command: string, env: NodeJS.ProcessEnv, timedOut = false, cleanup?: CleanupOptions, sandbox?: CheckSandbox) {
  const lead = /^cd +([\w./-]+) +&& /.exec(command);
  if (lead) { cwd = await workdir(cwd, lead[1]).catch(() => cwd); command = command.slice(lead[0].length); }
  const original = command;
  const script = /\b(?:npm |yarn |pnpm )(?:run )?([\w:-]+)/.exec(command);
  let portCommand = command;
  if (script) {
    const pkg = await readFile(join(cwd, 'package.json'), 'utf8').then(data => JSON.parse(data), () => null).catch(() => null);
    const body = pkg?.scripts?.[script[1]] ?? '';
    command += '\n' + body;
    if (body) portCommand = portCommand.replace(script[0], () => body);
  }
  const shell = /(?:^|[\s;&|])((?:\.\/)?[\w./-]+\.sh)(?=\s|$|[;&|])/.exec(command)?.[1];
  if (shell) {
    const body = await workdir(cwd, shell).then(file => readFile(file, 'utf8'), () => '');
    command += '\n' + body;
    portCommand += '\n' + body;
  }
  const ports = timedOut ? [] : portCommand.split(/[\n;&|]/).flatMap(part => {
    const server = /(?:^|[\s/])(vite(?!\s+build\b)|http-server|serve|next\s+(?:dev|start))(?=\s|$)/.exec(part);
    if (!server) return [];
    const args = part.slice(server.index + server[0].length);
    const strict = /(?:^|\s)--strictPort(?:=true)?(?=\s|$)/.test(args) ||
      server[1] === 'serve' && /(?:^|\s)--no-port-switching(?=\s|$)/.test(args);
    if (server[1] !== 'http-server' && !strict) return [];
    return [...part.matchAll(/(?:^|\s)(?:PORT=|--port[= ])(\d{1,5})\b/g)].map(m => +m[1]);
  });
  const call = /^(.*?)\bplaywright\s+test\b(.*)$/m.exec(command);
  // The reader loads project code, so it runs only as an owned command for a Playwright project.
  if (cleanup && (timedOut || call)) {
    const into = call && [...call[1].matchAll(/\bcd +([\w./-]+)/g)].at(-1)?.[1];
    const folder = into ? await workdir(cwd, into).catch(() => cwd) : cwd;
    const config = call ? configFlag(call[2]) ?? configFlag(original) ?? '' : '';
    const names = [...command.matchAll(/--project[= ]([\w.-]+)/g)].map(m => m[1]);
    // Search every config when no Playwright call shows which one the command uses,
    // or when a directory change on an earlier line hides the folder it runs in.
    const search = !call || !into && /(?:^|[\s;&|(])cd(?:\s|$)/.test(command.slice(0, call.index));
    const configs = search ? glob('**/playwright.config.{ts,js,mts,mjs,cts,cjs}', {
      cwd, exclude: ['**/node_modules/**', '**/Pods/**', '**/dist/**', '**/build/**'],
    }) : [config];
    for await (const file of configs) {
      const path = search ? await workdir(cwd, file).catch(() => undefined) : file;
      if (path === undefined) continue;
      const dir = search ? dirname(path) : folder;
      if (!await usesPlaywright(path ? dirname(resolve(dir, path)) : dir) && !await usesPlaywright(cwd)) continue;
      const result = await runProcess(process.execPath, ['-e', inspectBrowsers, timedOut ? 'ports' : 'check', search ? basename(path) : path, ...names],
        { cwd: dir, env, signal: AbortSignal.timeout(4000), cleanup, sandbox }).catch(() => undefined);
      // A broken config belongs to the check. Only block on verified missing executables.
      const report = result?.exit === 0 && result.output.split('\n').find(line => line.startsWith('FOREMAN_CHECK '));
      if (!report) continue;
      const info = JSON.parse(report.slice(14));
      for (const [name, file] of info.paths) {
        if (file && !await access(file, 1).then(() => true, () => false)) throw browser(name, file);
      }
      ports.push(...info.ports.map(Number));
    }
  }
  for (const port of new Set(ports)) if (port > 0 && port <= 65535 && (await portListeners(port)).length) throw busy(port);
}

export async function preflight(cwd: string, command?: string, tools: (Tool | undefined)[] = [], env = subscriptionEnvironment(), provider?: { store: ForemanStore; agent: Agent; refresh?: boolean; executable?: Executable }, cleanup?: CleanupOptions, sandbox?: CheckSandbox) {
  if (!await stat(cwd).then(s => s.isDirectory(), () => false)) throw folderMissing(cwd);
  if (!await access(process.execPath, 1).then(() => true, () => false)) throw node();
  await cached('node', async () => {
    try { await execute(process.execPath, ['--version'], { cwd, env: subscriptionEnvironment(), timeout: 2000 }); }
    catch { throw node(); }
  });
  if (provider) {
    const { store, agent } = provider;
    const { providerState } = await import('./providers.ts');
    const settings = await store.readSettings();
    // An injected executable does not use the Mac's configured subscription.
    if (!provider.executable || JSON.stringify(provider.executable) === JSON.stringify(settings.worker?.executables?.[agent])) {
      const status = (await providerState(store, settings, provider.refresh && agent))[agent];
      if (status.problem) throw new Environment({ agent, message: status.why + ' Check provider settings or test again.' });
    }
  }
  await Promise.all(tools.map(server => server && cached(JSON.stringify([cwd, server]), () => handshake(cwd, server))));
  if (command) await cached(JSON.stringify([cwd, command, env.PLAYWRIGHT_BROWSERS_PATH, !cleanup, sandbox]), () => requirements(cwd, command, env, false, cleanup, sandbox));
}

// A checking task rebuilds a deleted copy. A copy that cannot be rebuilt waits on the Mac instead of going to stuck.
export async function taskFolder(project: Project, task: Task, signal: AbortSignal, store: ForemanStore) {
  if (task.state !== 'checking' || !task.worktree || await stat(task.worktree).then(s => s.isDirectory(), () => false)) return;
  try { await ensureWorktree(project, task, signal, store); }
  catch { signal.throwIfAborted(); throw folderMissing(task.worktree); }
}

// Manual runs have no worker checkpoint. Recheck their prerequisites without replaying a release.
const manual = new WeakMap<ForemanStore, Map<string, Issue>>();
export function noteEnvironment(store: ForemanStore, label: string, error: unknown) {
  if (!(error instanceof Environment)) {
    if (error === undefined && manual.get(store)?.delete(label)) store.changes.emit('change', { path: store.root });
    return;
  }
  const issue = error.issue;
  const active = manual.get(store) ?? new Map<string, Issue>();
  active.set(label, issue);
  manual.set(store, active);
  store.changes.emit('change', { path: store.root });
  const retry = async () => {
    if (active.get(label) !== issue) return;
    try {
      await recheck(store, issue);
      if (active.get(label) === issue) {
        active.delete(label);
        store.changes.emit('change', { path: store.root });
      }
    } catch { setTimeout(retry, 30_000).unref(); }
  };
  setTimeout(retry, 30_000).unref();
}

async function recheck(store: ForemanStore, issue: Issue, restore?: () => Promise<void>) {
  // A checking task recreates its copy. Only a restored copy ends the wait.
  await restore?.();
  await preflight(issue.folder ?? store.root, undefined, [], undefined, issue.agent && { store, agent: issue.agent, refresh: true });
  if (issue.tool) await probes.get(issue.tool)?.();
  if (await unavailable(issue)) throw new Environment(issue);
}

export async function waiting(store: ForemanStore, task: Task) {
  const issue = task.worker?.environment;
  if (!issue) return false;
  if (issue.until > Date.now()) return true;
  try {
    await recheck(store, issue, task.state === 'checking' && issue.folder === task.worktree ? async () =>
      taskFolder(storyProject(await store.getProject(task.project), task), task, AbortSignal.timeout(120_000), store) : undefined);
  } catch {
    await store.updateTask(task.id, current => {
      if (current.worker?.environment?.until === issue.until) current.worker.environment.until = Date.now() + 30_000;
      return current;
    });
    return true;
  }
  await store.updateTask(task.id, current => {
    if (current.worker?.environment?.until === issue.until) {
      current.worker.environment_retry = issue.message;
      delete current.worker.environment;
    }
    return current;
  });
  return false;
}

export function problems(store: ForemanStore, tasks: readonly Readonly<Task>[]) {
  const rows = tasks.flatMap(task => {
    const issue = task.worker?.environment, pause = task.worker?.pause;
    if (!['inbox','queued','planning','running','checking','landing'].includes(task.state)) return [];
    if (issue) return [{ id: task.id, message: issue.message, action: issue.agent ? 'Test provider' : issue.browser && task.worktree ? 'Install browsers' : issue.port ? 'Stop verified leftover' : '', agent: issue.agent ?? '' }];
    if (!pause || pause.retry || pause.until <= Date.now()) return [];
    return [{ id: task.id, message: pause.reason || pause.agent + ' is paused. Check sign-in and usage limits.', action: 'Test provider', agent: pause.agent }];
  });
  for (const [label, issue] of manual.get(store) ?? []) rows.push({ id: '', message: label + ' — ' + issue.message, action: '', agent: '' });
  return rows;
}

export async function repair(store: ForemanStore, id: string) {
  const task = await store.getTask(id), issue = task.worker?.environment;
  if (!issue || !problems(store, [task]).some(row => row.id === id && row.action)) return;
  if (issue.port) {
    const result = await checkEnvironment(store, { busy: true, port: issue.port }, { retry: true, task: id });
    if (!result.stopped.length && (await portListeners(issue.port)).length) throw new ForemanError('Could not verify the server. Stop it manually.');
  } else if (issue.browser && task.worktree && ['chromium','webkit','firefox'].includes(issue.browser)) {
    const cwd = await workdir(task.worktree, (await store.getProject(task.project)).subdir);
    await execute(join(cwd, 'node_modules/.bin/playwright'), ['install', issue.browser], { cwd, env: subscriptionEnvironment(), timeout: 300000 })
      .catch(() => { throw new ForemanError('Installation failed. ' + issue.message); });
  }
  cache.clear();
  await store.updateTask(id, current => {
    if (current.worker?.environment?.until === issue.until) {
      current.worker.environment.until = 0;
      // The installer fetches the revision the project uses now, which may not be the stored one.
      delete current.worker.environment.path;
    }
    return current;
  });
}
