import { withHeavy } from '../worker/machine.ts';
import { homedir } from 'node:os';
import { checkRemote, classifyGitError, errorDetail, freeGB } from './health.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import { buildSlotBusy } from '../worker/build-queue.ts';
import { checkJob } from '../worker/job-needs.ts';
import { runProcess, subscriptionEnvironment } from '../worker/runner.ts';
import type { ReleaseManager } from '../worker/release.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, lstat } from 'node:fs/promises';
import { basename, dirname, normalize, resolve } from 'node:path';
import type { ForemanStore } from '../core/store.ts';

const run = promisify(execFile);
const generated = new Set(['node_modules', 'Pods', 'build', 'DerivedData', 'dist', 'coverage', 'tmp', '__pycache__', 'xcuserdata']);
const buildFiles = ['*.pbxproj', '*.podspec', 'Podfile', '*.gradle', '*.kts', '*.json', '*.js', '*.cjs', '*.mjs', '*.ts', '*.tsx', '*.rb', '*.sh', '*.plist', '*.yml', '*.yaml', '*.swift', '*.kt', 'justfile', 'Makefile', 'Fastfile'];
interface Problem { path: string; kind: 'missing-shared'; mentioned_in: string[]; directory: boolean }
interface Preflight { checked_at: string; problems: Problem[]; partial?: true }
const caches = new WeakMap<ForemanStore, Map<string, { at: number; key: string; result: Promise<Preflight> }>>();

/** Advice only. Git reads the owner's checkout; nothing installs, builds or writes there. */
export async function releasePreflight(store: ForemanStore, id: string, refresh = false): Promise<Preflight> {
  const project = await store.getProject(id), key = JSON.stringify([project.repo, project.subdir, project.share]);
  let cache = caches.get(store); if (!cache) caches.set(store, cache = new Map());
  const saved = cache.get(id);
  if (!refresh && saved?.key === key && Date.now() - saved.at < 60000) return saved.result;
  const result = check(); cache.set(id, { at: Date.now(), key, result });
  try { return await result; } catch (error) { if (cache.get(id)?.result === result) cache.delete(id); throw error; }

  async function check(): Promise<Preflight> {
    const root = resolve(project.repo, project.subdir), until = Date.now() + 20000;
    const result: Preflight = { checked_at: new Date().toISOString(), problems: [] };
    const git = async (...args: string[]) => {
      if (Date.now() >= until) { result.partial = true; return ''; }
      try { return (await run('git', ['-C', root, ...args], { timeout: Math.max(1, until - Date.now()), maxBuffer: 16 * 1024 * 1024 })).stdout; }
      catch (error: any) { if (error.killed || Date.now() >= until) { result.partial = true; return error.stdout ?? ''; } if (error.code === 1 && args[0] === 'grep') return ''; throw error; }
    };
    const shared = (project.share ?? []).map(path => normalize(path).replace(/\/$/, ''));
    const paths = (await git('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z')).split('\0').filter(Boolean)
      .map(path => path.replace(/\/$/, '')).filter(path => !path.split('/').some(part => part.startsWith('.') || generated.has(part)) && !/\.(?:log|ipa|zip|tsbuildinfo|xcarchive|md|txt)$/.test(path)) // notes and docs are never build inputs
      .filter(path => !shared.some(share => path === share || path.startsWith(share + '/'))).sort().slice(0, 300);
    for (let i = 0; i < paths.length && !result.partial; i += 4) {
      await Promise.all(paths.slice(i, i + 4).map(async path => {
        if (Date.now() >= until) { result.partial = true; return; }
        let info; try { info = await lstat(resolve(root, path)); } catch { return; }
        if (!info.isDirectory() && !info.isFile()) return;
        const base = basename(path), parent = dirname(path) === '.' ? '' : basename(dirname(path)) + '/';
        const needle = base.includes('.') && base.length >= 6 ? base : parent + base;
        const mentioned = (await git('grep', '-l', '-z', '-F', '-e', needle, '--', ...buildFiles)).split('\0').filter(Boolean).sort();
        if (mentioned.length) result.problems.push({ path, kind: 'missing-shared', mentioned_in: mentioned, directory: info.isDirectory() });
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
  const extra = async (cmd: string, i: number): Promise<Check> => {
    const item = { id: 'extra-' + i, title: 'Project check ' + (i + 1) };
    try {
      let commandSignal: AbortSignal;
      const result = await withHeavy(store, cutting ? 'release' : 'task-check', 'release check for ' + project.name, new AbortController().signal, slot => {
        commandSignal = AbortSignal.timeout(20000);
        return runProcess('/bin/sh', ['-c', cmd], { cwd, slot, signal: commandSignal, job: checkJob(store, project.id, cmd, { landing: cutting }), env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0' } });
      });
      if (!commandSignal!.aborted && !result.exit) return { ...item, status: 'pass', detail: 'The command passed.' };
      return { ...item, status: 'fail', detail: commandSignal!.aborted ? 'The check exceeded 20 seconds.' : 'The command failed.', output: errorDetail(result.output.trim().split('\n').at(-1) || ''), fix: 'Review this extra check in Project settings and try again.' };
    } catch { return { ...item, status: 'fail', detail: 'The extra check could not run.', fix: 'Check the project folder and the command in Project settings.' }; }
  };
  const [remoteLine, diskLine, command, extras, { state }] = await Promise.all([remote(), disk(), releaseCommand(project.release || '', cwd), Promise.all((project.release_checks ?? []).map(extra)), view]);
  const pending = state?.ok && state.unpushed;
  const busy = releases.alive, competing = trying.alive || buildSlotBusy();
  const checks: Check[] = [remoteLine, { id: 'previous', title: 'Previous version commit', status: pending ? 'fail' : 'pass', detail: pending ? 'The previous version commit still needs pushing.' : 'No previous version commit is waiting to be pushed.', fix: pending ? 'Press Push it now, then check again.' : undefined }, diskLine, command,
    { id: 'building', title: 'Other builds', status: busy ? 'fail' : 'pass', detail: busy ? 'A release or shared file is being made.' : competing ? 'Cut queues your release ahead of waiting checks. A running heavy job finishes first.' : 'No other build is running.', fix: busy ? 'Wait for it to finish, then check again.' : undefined }, ...extras];
  return { checked_at: new Date().toISOString(), checks };
}
