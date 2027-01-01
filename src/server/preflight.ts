import { Environment, noteEnvironment } from '../worker/environment.ts';
import { checkEnvironment, environmentReport, namedFailures, ServerFailureOutput } from '../worker/busy-port.ts';
import { withHeavy } from '../worker/machine.ts';
import { homedir } from 'node:os';
import { checkRemote, classifyGitError, errorDetail, freeGB } from './health.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import { buildSlotBusy, type BuildRelease } from '../worker/build-queue.ts';
import { checkJob } from '../worker/job-needs.ts';
import { runProcess, subscriptionEnvironment } from '../worker/runner.ts';
import type { ReleaseManager } from '../worker/release.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { access, lstat, open, opendir } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import type { ForemanStore } from '../core/store.ts';

const run = promisify(execFile);
const generated = new Set(['node_modules', 'Pods', 'build', 'DerivedData', 'dist', 'coverage', 'tmp', '__pycache__', 'xcuserdata']);
const buildFile = /^(?:Dockerfile(?:\..+)?|.+\.Dockerfile|(?:docker-)?compose(?:\..+)?\.ya?ml|package\.json|project\.pbxproj|[^/]+\.pbxproj|Podfile|[^/]+\.podspec|(?:build|settings)\.gradle(?:\.kts)?)$/i;
const testPath = /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:spec|test)\./;
const scriptFile = /\.(?:sh|bash|zsh|js|cjs|mjs|ts|py|rb)$/;
const shareLimit = 50 * 1024 * 1024;
interface Problem { path: string; kind: 'missing-shared'; mentioned_in: string[]; directory: boolean; bytes?: number; share_blocked?: true }
interface Preflight { checked_at: string; problems: Problem[]; partial?: true; local_build_advice?: true }

async function usesSsh(source: string, root: string, depth = 0): Promise<boolean> {
  if (depth > 3) return false;
  const tokens = source.match(/#[^\n]*|"[^"]*"|'[^']*'|[;&|\n]+|[^\s"';&|]+/g) ?? [];
  const unquote = (word: string) => word.replace(/^(["'])([\s\S]*)\1$/, '$2');
  let words: string[] = [];
  for (const token of [...tokens, '\n']) {
    if (!/^[;&|\n#]/.test(token)) {
      words.push(token);
      continue;
    }
    const start = words.findIndex(word => !/^\w+=/.test(word) && !/^(?:exec|then|do|else)$/.test(word));
    const [program = '', ...args] = start < 0 ? [] : words.slice(start);
    words = [];
    if (/^(?:\/usr\/bin\/)?ssh$/.test(unquote(program))) return true;
    if (!/^(?:[^\s]*\/)?(?:sh|bash|zsh)$/.test(unquote(program))) continue;
    const flags = args.findIndex(arg => !/^-[a-z]+$/.test(arg));
    if (flags < 0) continue;
    const target = unquote(args[flags]);
    if (args.slice(0, flags).some(flag => flag.includes('c')) && await usesSsh(target, root, depth + 1)) return true;
    // Read only literal shell script paths. Never run the release command.
    if (!/^(?:(?:\$HOME|\${HOME}|~)\/)?[\w./ -]+\.(?:sh|bash|zsh)$/.test(target)) continue;
    const path = target.replace(/^(?:\$HOME|\${HOME}|~)(?=\/)/, () => homedir());
    try {
      const file = await open(resolve(root, path), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      try {
        if (!(await file.stat()).isFile()) continue;
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await file.read(buffer);
        if (await usesSsh(buffer.toString('utf8', 0, bytesRead), root, depth + 1)) return true;
      } finally { await file.close(); }
    } catch { /* A missing or unreadable script cannot establish SSH use. */ }
  }
  return false;
}

function pathMention(path: string): RegExp {
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:(?:^|[\\s"'=:/])${literal}/|/${literal}(?=$|[\\s"'\\x3a;,)]|\\]))|["']${literal}(?=["':])`, 'm');
}

async function folderSize(path: string, until: number): Promise<number> {
  let bytes = 0;
  for await (const entry of await opendir(path)) {
    if (Date.now() >= until) throw new Error('Folder size check timed out');
    const child = join(path, entry.name);
    const info = await lstat(child);
    if (info.isDirectory()) bytes += await folderSize(child, until);
    else if (info.isFile()) bytes += info.size;
  }
  return bytes;
}

const caches = new WeakMap<ForemanStore, Map<string, { at: number; key: string; result: Promise<Preflight> }>>();

/** Advice only. Git reads the owner's checkout; nothing installs, builds or writes there. */
export async function releasePreflight(store: ForemanStore, id: string, refresh = false): Promise<Preflight> {
  const project = await store.getProject(id), key = JSON.stringify([project.repo, project.subdir, project.share, project.release]);
  let cache = caches.get(store); if (!cache) caches.set(store, cache = new Map());
  const saved = cache.get(id);
  if (!refresh && saved?.key === key && Date.now() - saved.at < 60000) return saved.result;
  const result = check(); cache.set(id, { at: Date.now(), key, result });
  try { return await result; } catch (error) { if (cache.get(id)?.result === result) cache.delete(id); throw error; }

  async function check(): Promise<Preflight> {
    const root = resolve(project.repo, project.subdir), until = Date.now() + 20000;
    const result: Preflight = { checked_at: new Date().toISOString(), problems: [] };
    const git = async (...args: string[]): Promise<string> => {
      if (Date.now() >= until) { result.partial = true; return ''; }
      try { return (await run('git', ['-C', root, ...args], { timeout: Math.max(1, until - Date.now()), maxBuffer: 16 * 1024 * 1024 })).stdout; }
      catch (error: any) { if (error.killed || Date.now() >= until) { result.partial = true; return error.stdout ?? ''; } if (error.code === 1 && args[0] === 'grep') return ''; throw error; }
    };
    const command = project.release ?? '';
    if (await usesSsh(command, root)) result.local_build_advice = true;
    const tracked = (await git('ls-files', '-z', '--', '.')).split('\0').filter(file => file && !testPath.test(file));
    const scripts = new Set(tracked.filter(file => scriptFile.test(file) || /(?:^|\/)(?:bin|scripts)\/[^/.]+$/.test(file)));
    const inputs = new Map<string, string>();
    const pending = new Set(tracked.filter(file => buildFile.test(basename(file))));
    function addScripts(source: string, from = '') {
      const words = source.match(/"[^"\n]+"|'[^'\n]+'|[^\s"';&|()<>]+/g) ?? [];
      for (const word of words) {
        const path = word.replace(/^["']|["']$/g, '');
        for (const candidate of [normalize(path), join(dirname(from), path)]) {
          if (scripts.has(candidate) && !inputs.has(candidate)) pending.add(candidate);
        }
      }
    }
    addScripts(command);
    for (const file of pending) {
      if (result.partial) break;
      let source = await git('grep', '-I', '-h', '-e', '.', '--', ':(literal)' + file);
      if (basename(file) === 'package.json') {
        try {
          const packageScripts = JSON.parse(source).scripts ?? {};
          source = Object.entries(packageScripts).filter(([name, value]) => !/^(?:pre|post)?test(?:$|:)/.test(name) && typeof value === 'string').map(([, value]) => value).join('\n');
        } catch { continue; }
      }
      inputs.set(file, source);
      if (basename(file) === 'package.json' || scripts.has(file)) addScripts(source, file);
    }
    if (command) inputs.set('Release command', command);
    const shared = (project.share ?? []).map(path => normalize(path).replace(/\/$/, ''));
    const paths = (await git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')).split('\0').filter(Boolean)
      .map(path => path.replace(/\/$/, '')).filter(path => !path.split('/').some(part => part.startsWith('.') || generated.has(part)) && !/\.(?:log|ipa|zip|tsbuildinfo|xcarchive|md|txt)$/.test(path)) // notes and docs are never build inputs
      .filter(path => !shared.some(share => path === share || path.startsWith(share + '/'))).sort().slice(0, 300);
    for (let i = 0; i < paths.length && !result.partial; i += 4) {
      await Promise.all(paths.slice(i, i + 4).map(async path => {
        if (Date.now() >= until) { result.partial = true; return; }
        let info; try { info = await lstat(resolve(root, path)); } catch { return; }
        if (!info.isDirectory() && !info.isFile()) return;
        const pattern = pathMention(path);
        const mentioned = [...inputs].filter(([, source]) => pattern.test(source)).map(([file]) => file).sort();
        if (!mentioned.length) return;
        const problem: Problem = { path, kind: 'missing-shared', mentioned_in: mentioned, directory: info.isDirectory() };
        if (problem.directory) {
          try { problem.bytes = await folderSize(resolve(root, path), until); }
          catch { if (Date.now() >= until) result.partial = true; }
          if (problem.bytes === undefined || problem.bytes > shareLimit) problem.share_blocked = true;
        }
        result.problems.push(problem);
      }));
    }
    result.problems.sort((a, b) => a.path.localeCompare(b.path));
    return result;
  }
}

export { checkRemote } from './health.ts';
type Check = { id: string; title: string; status: 'pass' | 'warn' | 'fail'; detail: string; fix?: string; output?: string };

async function releaseCommand(command: string, root: string): Promise<Check> {
  const item = { id: 'command', title: 'Release command' };
  if (!command.trim()) return { ...item, status: 'fail', detail: 'No release command is set.', fix: 'Add the command in Project settings.' };
  let cwd = root;
  const unknown = new Set<string>();
  const missing = new Set<string>();
  const segments = command.match(/(?:"[^"]*"|'[^']*'|[^;&|"'])+/g) ?? [];
  for (const segment of segments) {
    const words = (segment.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map(word => word.replace(/["']/g, '').replace(/^(?:\$HOME|~)(?=\/|$)/, homedir()));
    while (words.length && /^\w+=/.test(words[0])) words.shift();
    const [program, ...args] = words;
    if (!program || program === 'export') continue;
    const shell = /^(sh|bash|zsh)$/.test(basename(program));
    const interpreter = shell || /^(node|ruby|python[23]?|source|\.)$/.test(basename(program));
    for (const [i, word] of words.entries()) {
      if (word.startsWith('-') || word.includes('://') || /[$*`?<>]/.test(word)) continue;
      if (i === 0 && !word.includes('/')) continue; // Bare programs are looked up on PATH below.
      const directory = program === 'cd' && i === 1;
      const shellCommand = shell && i === 2 && /^-[il]*c$/.test(args[0]) && /^[\w.-]*\/[\w./-]+$/.test(word);
      const script = (interpreter && i === 1) || (shell && i === 2 && /^-[euxil]+$/.test(args[0])) || shellCommand;
      const keyFile = /^(?:-authenticationKeyPath|--(?:api[-_])?key[-_](?:file|path|filepath))$/.test(words[i - 1] ?? '');
      if (directory || script || keyFile || word.includes('/') || /\.(sh|rb|js|ts|py|p8|plist)$/.test(word)) {
        try { await access(resolve(cwd, word)); }
        catch {
          if (i === 0 || directory || script || keyFile) {
            return { ...item, status: 'fail', detail: 'Missing path: ' + word, fix: 'Restore the file or folder, or correct the release command in Project settings.' };
          }
          missing.add(word);
        }
      }
    }
    if (program === 'cd') { if (args[0]) cwd = resolve(cwd, args[0]); continue; }
    if (!program.includes('/')) {
      const found = await run('/bin/sh', ['-c', 'command -v "$1"', 'check', program], { cwd, env: subscriptionEnvironment() }).then(() => true, () => false);
      if (!found) unknown.add(program);
    }
  }
  const warnings = [];
  if (unknown.size) warnings.push('Foreman could not find these programs: ' + [...unknown].join(', ') + '.');
  if (missing.size) warnings.push('These arguments did not match existing paths: ' + [...missing].join(', ') + '.');
  if (warnings.length) return { ...item, status: 'warn', detail: warnings.join(' '), fix: 'Check that the release shell can find its programs and input files. Choose Cut anyway if the other arguments are expected.' };
  return { ...item, status: 'pass', detail: 'The programs and literal paths checked are available.' };
}

export async function releaseChecks(store: ForemanStore, releases: ReleaseManager, id: string, { trying, cutting = false }: { trying: { alive: boolean }; cutting?: boolean }) {
  const project = await store.getProject(id), cwd = resolve(project.repo, project.subdir);
  const signal = AbortSignal.timeout(20000);
  const remote = async (): Promise<Check> => {
    const item = { id: 'remote', title: 'Remote repository' };
    if (!project.base) return { ...item, status: 'fail', detail: 'No base branch is set.', fix: 'Choose the release branch in Project settings.' };
    try { await checkRemote(project.repo, project.base, signal); return { ...item, status: 'pass', detail: 'Fetch and trial push succeeded for ' + project.base + '.' }; }
    catch (error) {
      const output = errorDetail(error), reason = classifyGitError(output);
      return { ...item, status: 'fail', detail: reason.message, fix: reason.fix || 'Check network access, the origin address and permission to push. Then check again.', output };
    }
  };
  const view = releases.view(id);
  const disk = async (): Promise<Check> => {
    const item = { id: 'disk', title: 'Free disk space' };
    const used = (await view).state?.disk_used, needed = used === undefined ? 10 : Math.max(2, used * 1.5 / 1e9);
    try {
      const free = await freeGB(worktreeRoot(await store.readSettings()));
      return { ...item, status: free < needed ? 'fail' : free < 2 * needed ? 'warn' : 'pass', detail: free.toFixed(1) + ' GB available. This release needs an estimated ' + needed.toFixed(1) + ' GB.', fix: free < 2 * needed ? 'Free space under Kept on this Mac, then check again.' : undefined };
    } catch { return { ...item, status: 'fail', detail: 'Foreman could not measure free space.', fix: 'Check the build folder location and its permissions.' }; }
  };
  const commands = project.release_checks ?? [];
  const extra = async (cmd: string, i: number, held?: BuildRelease, stop?: AbortSignal): Promise<Check | undefined> => {
    const item = { id: 'extra-' + i, title: 'Project check ' + (i + 1) };
    const admission = new AbortController();
    try {
      let commandSignal: AbortSignal;
      const startup = new ServerFailureOutput(), stdout = startup.stream(), stderr = startup.stream();
      const run = (slot: BuildRelease) => {
        const timeout = AbortSignal.timeout(20000);
        commandSignal = stop ? AbortSignal.any([timeout, stop]) : timeout;
        return runProcess('/bin/sh', ['-c', cmd], {
          cwd, slot, signal: commandSignal, stdout, stderr, job: checkJob(store, project.id, cmd, { landing: cutting }),
          // Extra checks run in the owner's checkout. Only sweep their own group there.
          cleanup: { store, root: cwd, groupOnly: true, log: line => store.changes.emit('warning', line) },
          env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0' },
        });
      };
      const result = held ? await run(held) : await withHeavy(store, cutting ? 'release' : 'task-check', 'release check for ' + project.name, admission.signal, run, async () => {
        // A release may have started since the initial check. Let Cut show the wait and offer Stop.
        if (releases.busy(id) || (await releases.otherBuild(id))?.building) admission.abort();
      }, undefined, id);
      stdout('\n'); stderr('\n');
      if (result.exit && startup.failure) {
        const { message } = await checkEnvironment(store, startup.failure);
        return { ...item, status: 'fail', detail: environmentReport(message, namedFailures(result.output, [cwd])) };
      }
      if (!commandSignal!.aborted && !result.exit) return { ...item, status: 'pass', detail: 'The command passed.' };
      return { ...item, status: 'fail', detail: commandSignal!.aborted ? 'The check exceeded 20 seconds.' : 'The command failed.', output: errorDetail(result.output.trim().split('\n').at(-1) || ''), fix: 'Review this extra check in Project settings and try again.' };
    } catch (error) {
      if (admission.signal.aborted) return;
      noteEnvironment(store, 'Release check for ' + project.id, error);
      if (error instanceof Environment) return { ...item, status: 'fail', detail: error.message };
      return { ...item, status: 'fail', detail: 'The extra check could not run.', fix: 'Check the project folder and the command in Project settings.' }; }
  };
  const projectChecks = async () => {
    if (!commands.length) return [];
    await releases.recover();
    if (releases.busy(id) || (await releases.otherBuild(id))?.building) return [];
    return Promise.all(commands.map((cmd, i) => extra(cmd, i)));
  };
  const [remoteLine, diskLine, command, extras, { state }] = await Promise.all([remote(), disk(), releaseCommand(project.release || '', cwd), projectChecks(), view]);
  const deferred = commands.some((_, i) => !extras[i]) ? async (slot: BuildRelease, stop: AbortSignal) => {
    for (const [i, cmd] of commands.entries()) {
      if (extras[i]) continue;
      stop.throwIfAborted();
      const check = await extra(cmd, i, slot, stop);
      stop.throwIfAborted();
      if (check?.status !== 'pass') throw new Error([check?.title, check?.detail, check?.output, check?.fix].filter(Boolean).join(' '));
    }
  } : undefined;
  const pending = state?.ok && state.unpushed;
  const other = await releases.otherBuild(id);
  const busy = releases.busy(id), competing = trying.alive || buildSlotBusy();
  const detail = busy ? 'This project is already making a release or shared file.'
    : other?.building ? `Cut queues your ${deferred ? 'project checks and ' : ''}release to start automatically when the ${other.name} build finishes.`
    : other ? `The ${other.name} build is finished. You can cut this release without waiting for Apple.`
    : competing ? 'Cut queues your release ahead of waiting checks. A running heavy job finishes first.' : 'No other build is running.';
  const checks: Check[] = [remoteLine, { id: 'previous', title: 'Previous version commit', status: pending ? 'fail' : 'pass', detail: pending ? 'The previous version commit still needs pushing.' : 'No previous version commit is waiting to be pushed.', fix: pending ? 'Press Push it now, then check again.' : undefined }, diskLine, command,
    { id: 'building', title: 'Other builds', status: busy ? 'fail' : 'pass', detail, fix: busy ? 'Wait for it to finish, then check again.' : undefined }, ...extras.filter(c => c !== undefined)];
  return { checked_at: new Date().toISOString(), checks, deferred };
}
