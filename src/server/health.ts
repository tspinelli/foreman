import type { CacheHealth } from './cache-health.ts';
import { dataFolderChecks, projectBackupChecks } from './disk-health.ts';
import type { BuildRelease } from '../worker/build-queue.ts';
import { pressureWarning, withHeavy, weight } from '../worker/machine.ts';
import { readableSecretFiles } from '../core/shared.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWrite, shellQuote, textFile } from '../core/files.ts';
import type { Agent, ForemanStore, Project, Settings } from '../core/index.ts';
import { buildStorage, derivedDataRoot, worktreeRoot } from '../worker/cleanup.ts';
import { git, resolveBase } from '../worker/git.ts';
import { modelCatalog } from '../core/models.ts';
import { retryModels } from '../worker/config.ts';
import { runProcess, subscriptionEnvironment } from '../worker/runner.ts';
import { waitingItems } from './waiting.ts';

// Headroom for a full Xcode build and archive.
const GB = 1e9, warnGB = 20, failGB = 8;
type Status = 'pass' | 'warn' | 'fail' | 'info';
type Item = { href?: string; installed?: boolean; version?: string; signed_in?: boolean; id: string; group: 'remote' | 'cli' | 'disk' | 'secrets' | 'waiting' | 'performance'; project?: string; agent?: Agent; title: string; status: Status; message: string; storage?: Awaited<ReturnType<typeof buildStorage>>; detail?: string; fix?: string };
type Group = Exclude<Item['group'], 'waiting' | 'performance'>;
const groups: Group[] = ['remote', 'cli', 'disk', 'secrets'];
type Result = { checked_at: string | null; checked?: Partial<Record<Group, string>>; items: Item[] };
function offItem(agent: Agent): Item {
  return { group: 'cli', agent, id: agent, title: agent === 'claude' ? 'Claude CLI' : 'Codex CLI',
    status: 'info', message: 'This provider is turned off in Settings, so Foreman skips it. There is nothing to do.' };
}
async function addPressureWarning(store: ForemanStore, items: Item[]) {
  const warning = await pressureWarning(store);
  if (warning) items.push({ group: 'disk', id: 'machine-pressure', title: 'Sustained pressure on this Mac', status: 'warn', message: warning + ' Open Machine to see what was running.', href: '/machine' });
}
export async function readHealth(store: ForemanStore, waiting?: Awaited<ReturnType<typeof waitingItems>>): Promise<Result> {
  const result: Result = JSON.parse(await textFile(await store.path('health.json'), '{"checked_at":null,"items":[]}'));
  const settings = await store.readSettings();
  const projects = new Set(['', ...(await store.listProjects()).map(project => project.id)]);
  result.items = result.items.filter(({ project, id }) => projects.has(project ?? /^project-backup-([a-z0-9-]+)-\//.exec(id)?.[1] ?? ''));
  result.items = result.items.filter(item => item.id !== 'machine-pressure' && (item.group !== 'cli' || !item.agent || !settings.providers?.[item.agent]?.off && item.status !== 'info'));
  await addPressureWarning(store, result.items);
  for (const agent of ['claude', 'codex'] as const) if (settings.providers?.[agent]?.off) result.items.push(offItem(agent));
  for (const item of waiting ?? await waitingItems(store)) result.items.push({ group: 'waiting', status: 'warn', id: item.id,
    project: item.project, title: item.title, message: item.blocked + ' ' + item.wait, href: item.href });
  return result;
}

export function classifyGitError(text: string, remote = 'origin'): Pick<Item, 'status' | 'message' | 'fix'> {
  if (/could not resolve host|repository moved|repository has moved|repository .*not found|does not appear to be a git repository/i.test(text))
    return { status: 'fail', message: 'The remote host moved or could not be found, so Foreman cannot fetch or push. Confirm the new address with the host.', fix: 'git remote -v\ngit remote set-url ' + remote + ' <new-address>' };
  if (/host key verification failed|remote host identification has changed/i.test(text))
    return { status: 'fail', message: 'Foreman blocked the connection because it could not trust the SSH host key. Verify the fingerprint with the host before replacing the saved key.', fix: 'ssh-keygen -R <host>\nssh -T git@<host>' };
  if (/permission denied \(publickey\)|authentication failed|\b403\b/i.test(text))
    return { status: 'fail', message: 'The host rejected Foreman’s sign-in and blocked access. Check repository access and the key registered with the host.', ...(/publickey/i.test(text) ? { fix: 'ssh -T git@<host>' } : {}) };
  if (/network is unreachable|timed? out/i.test(text)) return { status: 'warn', message: 'Foreman could not reach the remote. Check the connection and try again.' };
  if (/non-fast-forward|fetch first|src refspec .* does not match any/i.test(text)) return { status: 'warn', message: 'The local remote branch may be out of date. Fetch and check again.', fix: 'git fetch ' + remote };
  return { status: 'warn', message: 'Foreman could not confirm that it can fetch and push. Open Details for the Git error and check again after resolving it.' };
}

function detail(output: string) {
  return output.replace(/(\w+:\/\/)[^\s/'"]+@/g, '$1').replace(/(https?:\/\/[^\s?'"]+)\?[^\s'"]+/gi, '$1')
    .replace(/(using an API key)\b[^\n]*/gi, '$1').replace(/\bsk-[\w-]+/g, '[redacted]').trim().slice(-2000);
}

export function errorDetail(error: unknown) {
  return detail(error instanceof Error ? error.message : String(error));
}

export async function checkRemote(repo: string, base: string, signal: AbortSignal, remote = 'origin') {
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: repo, signal, env: {
    ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes',
  } }).catch(error => {
    if (error.name === 'AbortError' && signal.reason?.name === 'TimeoutError') throw new Error('Connection timed out.', { cause: error });
    throw error;
  });
  const fetch = await git('fetch', '--no-tags', '--', remote, 'refs/heads/' + base);
  const push = await git('push', '--no-verify', '--dry-run', '--porcelain', '--', remote, 'FETCH_HEAD:refs/heads/' + base);
  return detail(fetch.stderr + push.stderr + push.stdout);
}

export async function remoteCheck(p: Project): Promise<Item> {
  const item = { group: 'remote' as const, id: 'remote-' + p.id, project: p.id, title: p.name + ' remote' };
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: resolve(p.repo, p.subdir || '.'), env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 30000 });
  let remote = 'origin';
  try {
    const remotes = (await git('remote')).stdout.trim().split('\n').filter(Boolean);
    if (!remotes.length) return { ...item, status: 'pass', message: 'This project has no remote, so landing stays on this computer. There is nothing to do.' };
    remote = remotes.includes('origin') ? 'origin' : remotes[0];
    const base = p.base || (await git('ls-remote', '--symref', '--', remote, 'HEAD')).stdout.match(/^ref: refs\/heads\/(.+)\tHEAD/m)?.[1];
    if (!base) throw new Error('The remote did not announce a default branch.');
    const configured = (await git('config', '--get', 'branch.' + base + '.remote').catch(() => ({ stdout: '' }))).stdout.trim();
    if (remotes.includes(configured)) remote = configured;
    const output = await checkRemote(resolve(p.repo, p.subdir || '.'), base, AbortSignal.timeout(30000), remote);
    return { ...item, status: 'pass', message: 'Fetch and trial push succeeded for ' + base + '. There is nothing to do.', detail: output };
  } catch (error: any) {
    const output = detail((error.killed ? 'Connection timed out.\n' : '') + (error.stderr || error.message));
    return { ...item, ...classifyGitError(output, /^[\w./-]+$/.test(remote) ? remote : "'" + remote.replaceAll("'", "'\\''") + "'"), detail: output };
  }
}

async function lfsCheck(project: Project): Promise<Item | undefined> {
  const signal = AbortSignal.timeout(20000);
  const assignment = String.raw`^[[:space:]]*("[^"\\]*(\\.[^"\\]*)*"|[^#[:space:]"][^[:space:]]*)[[:space:]]+([^[:space:]]+[[:space:]]+)*filter=lfs([[:space:]]|$)`;
  try {
    await git(project.repo, ['grep', '-q', '-E', assignment, 'HEAD', '--', ':(glob)**/.gitattributes'], signal);
    const remotes = (await git(project.repo, ['remote'], signal)).split('\n').filter(Boolean);
    if (!remotes.length) return undefined;
    const base = project.base || (await resolveBase(project.repo, signal)).name;
    const configured = await git(project.repo, ['config', '--get', 'branch.' + base + '.remote'], signal).catch(() => '');
    const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
    const quote = (name: string) => /^[\w./-]+$/.test(name) ? name : shellQuote(name);
    return { group: 'remote', id: 'lfs-' + project.id, project: project.id, title: project.name + ' large files (Git LFS)', status: 'warn',
      message: 'Foreman pushes without Git hooks, so it does not upload Git LFS files. After Foreman lands work, run this command from the project repository.',
      fix: `git lfs push --all ${quote(remote)} ${quote(base)}` };
  } catch { return undefined; }
}

async function command(agent: string, args: string[], cwd: string, slot?: BuildRelease) {
  let stdout = '';
  const r = await runProcess(agent, args, { cwd, slot, background: weight('health').background, signal: AbortSignal.timeout(120000), env: subscriptionEnvironment(), stdout: chunk => { stdout = (stdout + chunk).slice(-65536); } });
  if (r.exit) throw new Error(r.output.trim() || 'Command exited with status ' + r.exit);
  return stdout.trim() || r.output.trim();
}
export async function lightModel(store: ForemanStore, agent: Agent) {
  const ids = retryModels(await modelCatalog(store, false, true), agent);
  return (agent === 'claude' ? ['haiku', 'sonnet'] : ['-luna', '-sol'])
    .map(tier => ids.find(id => agent === 'claude' ? id === tier : id.endsWith(tier))).find(Boolean);
}

export async function testProvider(store: ForemanStore, settings: Settings, agent: Agent, idle: () => Promise<boolean>) {
  const cli = settings.worker?.executables?.[agent];
  return withHeavy(store, 'health', 'provider check for ' + agent, new AbortController().signal, async slot =>
    cliCheck(agent, idle, (_, args, cwd) => command(cli?.command ?? agent, [...cli?.args ?? [], ...args], cwd, slot), await lightModel(store, agent)));
}

export async function cliCheck(agent: Agent, idle: () => Promise<boolean>, run = command, model?: string): Promise<Item> {
  const item: Pick<Item, 'group' | 'agent' | 'id' | 'title' | 'installed' | 'version' | 'signed_in'> = { group: 'cli' as const, agent, id: agent, title: agent === 'claude' ? 'Claude CLI' : 'Codex CLI' };
  const dir = await mkdtemp(join(tmpdir(), 'foreman-health-'));
  try {
    let version: string;
    try {
      const output = await run(agent, ['--version'], dir);
      const match = output.match(/\b\d+\.\d+\.\d+\b/);
      if (!match) throw new Error(output || 'No version output');
      version = match[0];
      item.installed = true; item.version = version;
    }
    catch (error) { return { ...item, installed: false, detail: errorDetail(error), status: 'fail', message: 'Foreman cannot start work with this agent because its command did not run. Check that it is installed and that Foreman can find it.', fix: 'type -a ' + agent }; }
    try {
      const login = await run(agent, agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'], dir);
      let authMethod: unknown;
      if (agent === 'claude') {
        try { authMethod = JSON.parse(login)?.authMethod; } catch { /* Report the original CLI response below. */ }
      }
      if (!(agent === 'claude' ? authMethod === 'claude.ai' : /logged in using chatgpt/i.test(login))) throw new Error(login || 'No sign-in status output');
    } catch (error) { return { ...item, signed_in: false, detail: errorDetail(error), status: 'fail', message: 'Foreman cannot start work with this agent until you sign in using your subscription. Sign in and check again.', fix: agent === 'claude' ? 'claude /login' : 'codex login' }; }
    item.signed_in = true;
    if (!model) return { ...item, status: 'warn', message: 'Sign-in works, but Foreman skipped the reply test because no light or standard model was available. If work with this agent stalls, check that it can answer in a terminal.', detail: version };
    if (!await idle()) return { ...item, status: 'pass', message: 'Signed in with your subscription. The reply test runs when the board is idle, so there is nothing to do.', detail: version };
    const reply = await run(agent, agent === 'claude' ? ['-p', 'Reply with OK', '--max-turns', '1', '--model', model] : ['exec', '--model', model, '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply with OK'], dir);
    const firstLine = reply.trim().split(/\r?\n/, 1)[0].trim();
    if (!/^\W*OK\b/i.test(firstLine)) throw new Error(reply || 'No prompt output');
    return { ...item, status: 'pass', message: 'The agent signed in with a subscription and answered the test prompt. There is nothing to do.', detail: version + '\n' + detail(reply) };
  } catch (error) { return { ...item, detail: errorDetail(error), status: 'warn', message: 'The agent did not answer the test as expected, so Foreman could not confirm it is ready. Try the agent in a terminal and check again.' }; }
  finally { await rm(dir, { recursive: true, force: true }); }
}

export async function freeGB(path: string): Promise<number> {
  try { const s = await statfs(path); return s.bavail * s.bsize / GB; }
  catch (error: any) { if (error.code === 'ENOENT' && dirname(path) !== path) return freeGB(dirname(path)); throw error; }
}

export class HealthCheck {
  readonly store: ForemanStore;
  readonly options: { enabled: boolean; idle(): Promise<boolean>; run?: typeof command; cache?: () => CacheHealth['report'] };
  constructor(store: ForemanStore, options: HealthCheck['options']) { this.store = store; this.options = options; }
  timer?: ReturnType<typeof setInterval>;
  private controller = new AbortController();
  private pending = Promise.resolve();
  private requests = new Map<Group | undefined, Promise<Result>>();
  private overviewSample?: { ms: number; bytes: number };
  private cpuTimer?: ReturnType<typeof setInterval>;
  private cpuStart?: { at: number; usage: NodeJS.CpuUsage };
  private idleCorePercent?: number;
  recordOverview(ms: number, bytes: number) { this.overviewSample = { ms, bytes }; }
  async view(waiting?: Awaited<ReturnType<typeof waitingItems>>) {
    const result = await readHealth(this.store, waiting);
    const cache = this.options.cache?.();
    if (cache?.backup === 'excluded') result.items.push({
      group: 'disk', id: 'cache-backup', title: 'Foreman cache in Time Machine',
      status: 'info', message: `Time Machine leaves out ${basename(cache.path)}, Foreman’s rebuildable cache. There is nothing to do.`, detail: cache.path,
    });
    if (this.store.cacheWarning) result.items.push({
      group: 'disk', id: 'cache-migration', title: 'Foreman cache move needs attention', status: 'warn', message: 'Foreman could not move its rebuildable cache out of the data folder. See Details for the destination and how to retry the move.', detail: this.store.cacheWarning,
    });
    if (cache?.warning) result.items.push({
      group: 'disk', id: 'cache-warning', title: 'Foreman cache needs attention', status: 'warn', message: 'Foreman found a cache issue that can use extra disk space or slow down this Mac. Open Machine for the recommended action.', detail: cache.warning, href: '/machine',
    });
    if (cache?.cleanupError) result.items.push({
      group: 'disk', id: 'cache-cleanup', title: 'Cleanup could not finish', status: 'warn',
      detail: cache.cleanupError, message: 'Some rebuildable files could not be removed and still use disk space. Check the path and permissions in Details, then retry from the affected project’s storage settings.',
    });
    if (this.overviewSample) {
      const { ms, bytes } = this.overviewSample;
      result.items.push({
        group: 'performance', id: 'overview-duration', title: 'Board response time', href: ms >= 300 ? '/machine' : undefined,
        status: ms >= 300 ? 'warn' : 'pass',
        message: `The last board overview took ${ms.toFixed(1)} ms on the server. ${ms >= 300 ? "The board may feel slow. Check Machine for other activity." : "There is nothing to do."}`,
      }, {
        group: 'performance', id: 'overview-size', title: 'Board response size',
        status: bytes > 300_000 ? 'warn' : 'pass',
        message: `The last board overview sent ${(bytes / 1000).toFixed(1)} KB of JSON. ${bytes > 300_000 ? "A large response can slow the board. Check again after the board refreshes." : "There is nothing to do."}`,
      });
    }
    if (this.idleCorePercent !== undefined) result.items.push({
      group: 'performance', id: 'idle-cpu', title: 'Server CPU while idle', href: this.idleCorePercent >= 5 ? '/machine' : undefined,
      status: this.idleCorePercent >= 5 ? 'warn' : 'pass',
      message: `Foreman averaged ${this.idleCorePercent.toFixed(1)}% of one CPU core over an idle minute. ${this.idleCorePercent >= 5 ? "This can slow other apps. Open Machine to see what is running." : "There is nothing to do."}`,
    });
    return result;
  }
  private async sampleCpu() {
    try {
      if (!await this.options.idle()) { this.cpuStart = undefined; return; }
    } catch { this.cpuStart = undefined; return; }
    if (!this.cpuTimer) return;
    const at = performance.now();
    if (!this.cpuStart) { this.cpuStart = { at, usage: process.cpuUsage() }; return; }
    const elapsed = at - this.cpuStart.at;
    if (elapsed < 60_000) return;
    const { user, system } = process.cpuUsage(this.cpuStart.usage);
    this.idleCorePercent = (user + system) / (elapsed * 10);
    this.cpuStart = { at, usage: process.cpuUsage() };
  }
  start() {
    if (!this.cpuTimer) {
      let sampling = false;
      this.cpuTimer = setInterval(async () => {
        if (sampling) return;
        sampling = true;
        try { await this.sampleCpu(); } finally { sampling = false; }
      }, 10_000);
      this.cpuTimer.unref();
      void this.sampleCpu();
    }
    if (!this.options.enabled || this.timer) return;
    this.controller = new AbortController();
    const tick = async (startup = false) => {
      try { if (startup || Date.now() - Date.parse((await this.view()).checked_at ?? '1970-01-01') >= 20 * 3600000) await this.check(); }
      catch (error: any) { this.store.changes.emit('warning', error.message); }
    };
    void tick(true); this.timer = setInterval(() => void tick(), 3600000); this.timer.unref();
  }
  stop() {
    this.controller.abort();
    clearInterval(this.timer); this.timer = undefined;
    clearInterval(this.cpuTimer); this.cpuTimer = undefined; this.cpuStart = undefined;
  }
  check(group?: Group): Promise<Result> {
    const existing = this.requests.get(group);
    if (existing) return existing;
    const request = this.pending.then(() => withHeavy(this.store, 'health', 'health check', this.controller.signal, slot => this.collect(group, slot))).finally(() => { this.requests.delete(group); });
    this.requests.set(group, request);
    this.pending = request.then(() => {}, () => {});
    return request;
  }
  private async collect(group: Group | undefined, slot: BuildRelease): Promise<Result> {
    const saved = group ? await this.view([]) : undefined;
    const projects = group === 'cli' ? [] : await this.store.listProjects();
    const items: Item[] = [];
    if (!group || group === 'secrets') {
      for (const project of projects) {
        const row = { group: 'secrets' as const, id: 'secrets-' + project.id, project: project.id, title: project.name + ': Secret files readable by agents', href: '/p/' + encodeURIComponent(project.id) + '/settings' };
        try {
          const names = await readableSecretFiles(project);
          items.push({ ...row, status: names.length ? 'fail' : 'pass', message: names.length
            ? 'Available in agent copies: ' + names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more.` : '.') + ' Agents could read these files. Review Agent file access in Project settings.'
            : 'No secret files are marked readable in the agent copy. There is nothing to do.' });
        } catch { items.push({ ...row, status: 'warn', message: 'Foreman could not check which files agents can read. Review the project folder and Agent file access in Project settings.' }); }
      }
    }
    if (!group || group === 'remote') {
      for (const project of projects) {
        items.push(await remoteCheck(project));
        const lfs = await lfsCheck(project);
        if (lfs) items.push(lfs);
      }
    }
    if (!group || group === 'cli') {
      const settings = await this.store.readSettings();
      for (const agent of ['claude', 'codex'] as const) {
        if (settings.providers?.[agent]?.off) { items.push(offItem(agent)); continue; }
        items.push(await cliCheck(agent, this.options.idle, this.options.run ?? ((agent, args, cwd) => command(agent, args, cwd, slot)), await lightModel(this.store, agent)));
      }
    }
    if (!group || group === 'disk') {
      const settings = await this.store.readSettings();
      await addPressureWarning(this.store, items);
      items.push(...await dataFolderChecks(this.store.root, { cacheRoot: this.store.cacheRoot, cacheMoveFailed: Boolean(this.store.cacheWarning) }));
      const disk = { group: 'disk' as const, id: 'space', title: 'Space for a build and release' };
      try {
        const copies = await freeGB(worktreeRoot(settings)), builds = await freeGB(derivedDataRoot(settings)), free = Math.min(copies, builds);
        items.push({
          ...disk,
          status: free < failGB ? 'fail' : free < warnGB ? 'warn' : 'pass',
          detail: 'Free for copies: ' + copies.toFixed(1) + ' GB. Free for builds: ' + builds.toFixed(1) + ' GB.',
          message: free < warnGB
            ? 'There may be too little space to finish a build or release. Remove eligible files in project storage or move other files off this drive until 20 GB is free.'
            : 'There is enough space for a build and release. There is nothing to do.',
        });
      } catch { items.push({ ...disk, status: 'warn', message: 'Free space could not be measured. Check the configured storage folders.' }); }
      for (const project of projects) {
        items.push(...await projectBackupChecks(project, this.controller.signal));
        const row = { group: 'disk' as const, id: 'storage-' + project.id, project: project.id, title: project.name + ' storage' };
        try {
          const storage = await buildStorage(this.store, project, weight('health').background);
          const amount = storage.total_removable < 10_000_000 ? 'Nothing to clean up.' : 'You can free space by removing eligible project files.';
          items.push({ ...row, status: storage.total_removable > 10 * GB || storage.warnings.length ? 'warn' : 'pass', message: [amount, ...storage.warnings].join(' '), storage });
        } catch { items.push({ ...row, status: 'warn', message: 'Foreman could not measure storage, so it cannot tell what can be freed. Open project settings to try again.' }); }
      }
    }
    const now = new Date().toISOString(), path = await this.store.path('health.json');
    const result = group && saved ? {
      checked_at: saved.checked_at, checked: { ...saved.checked, [group]: now },
      items: groups.flatMap(key => key === group ? items : saved.items.filter(item => item.group === key)),
    } : { checked_at: now, checked: { remote: now, cli: now, disk: now, secrets: now }, items };
    await atomicWrite(path, JSON.stringify(result));
    this.store.changes.emit('change', { path });
    return result;
  }
}
