import { mkdir, realpath, stat, lstat, readlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Project, Task } from '../core/index.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export async function git(repo: string, args: string[], signal: AbortSignal, timeout = 20000, input?: string): Promise<string> {
  let stdout = '';
  let pushOutput = '';
  const fullOutput = args.includes('-z') || args.includes('--cherry-pick') || args[0] === 'for-each-ref';
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const result = await runProcess('git', ['-C', repo, ...args], { cwd: repo, signal: combined, input, env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false' }, stderr: chunk => { if (args[0] === 'push') pushOutput += chunk; }, stdout: chunk => { if (args[0] === 'push') pushOutput += chunk; stdout = fullOutput ? stdout + chunk : (stdout + chunk).slice(-262144); } });
  if (result.exit) throw new Error([pushOutput.trim() || result.output.trim(), combined.aborted ? String(combined.reason) : ''].filter(Boolean).join('\n') || `git ${args[0]} failed`);
  return args.includes('-z') ? stdout : stdout.trim();
}
// The build after the one recorded on the base branch (iOS projects); undefined when there is none.
export async function nextBuild(repo: string, base = ''): Promise<string | undefined> {
  const signal = AbortSignal.timeout(5000);
  try {
    let ref: string;
    try { ref = await git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`], signal); } catch { ref = await baseHead(repo, signal, base); }
    const current = await buildNumber(repo, ref, signal);
    return current === undefined ? undefined : String(current + 1);
  } catch { return undefined; }
}
/** The build number recorded in the Xcode project at a commit. */
export async function buildNumber(repo: string, ref: string, signal: AbortSignal): Promise<number | undefined> {
  let found = '';
  try { found = await git(repo, ['grep', '-h', '-o', '-E', 'CURRENT_PROJECT_VERSION = [0-9]+', ref, '--', '*.pbxproj'], signal); } catch { return undefined; }
  const current = Math.max(...[...found.matchAll(/\d+/g)].map(m => Number(m[0])));
  return Number.isFinite(current) ? current : undefined;
}

export async function baseHead(repo: string, signal: AbortSignal, preferred = ''): Promise<string> {
  return (await resolveBase(repo, signal, preferred)).commit;
}
export async function copyBranch(task: Task, branch: string, signal: AbortSignal) {
  const tree = task.worktree!;
  const run = (args: string[]) => git(tree, args, signal);
  const head = await run(['rev-parse', '--verify', 'refs/heads/' + branch + '^{commit}']).catch(() => {
    signal.throwIfAborted();
    throw new Error(`Branch ${branch} no longer exists.`);
  });
  const range = task.base + '..' + head;
  if (await run(['rev-list', '-1', '--merges', range])) {
    throw new Error(`Branch ${branch} contains merge commits, and Foreman only copies branches with a straight line of commits. Rebase or squash that branch outside Foreman, or start the task without it.`);
  }
  const picking = () => run(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD']).catch(() => '');
  const sequencer = resolve(tree, await run(['rev-parse', '--git-path', 'sequencer']));
  const sequencing = () => stat(sequencer).then(entry => entry.isDirectory(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (await picking() || await sequencing()) await run(['cherry-pick', '--abort']);
  const missing = await run(['rev-list', '--reverse', '--right-only', '--cherry-pick', 'HEAD...' + head]);
  if (missing) {
    try { await git(tree, ['cherry-pick', '--allow-empty', '--stdin'], signal, 600000, missing + '\n'); }
    catch (error) {
      signal.throwIfAborted();
      const files = (await run(['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);
      const commit = await picking();
      if (commit || await sequencing()) await run(['cherry-pick', '--abort']);
      if (!files.length) throw error;
      throw new Error(`Foreman could not copy the work from branch ${branch}: commit ${commit.slice(0, 8)} clashes in ${files.join(', ')}. Fix it on that branch, or start the task without it.`);
    }
  }
  return { branch, head, commits: Number(await run(['rev-list', '--count', range])) };
}
export async function resolveBase(repo: string, signal: AbortSignal, preferred = '', localOnly = false) {
  if (preferred) {
    try { return { name: preferred, commit: await git(repo, ['rev-parse', '--verify', `refs/heads/${preferred}^{commit}`], signal) }; }
    catch { throw new Error(`The project's base branch "${preferred}" doesn't exist in the repository.`); }
  }
  let branch = '';
  try { branch = (await git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD'], signal)).replace('refs/remotes/origin/', ''); } catch {}
  for (const ref of [...(branch ? [`refs/heads/${branch}`] : []), ...(branch && !localOnly ? [`refs/remotes/origin/${branch}`] : []), 'refs/heads/main', 'refs/heads/master']) {
    try { return { name: ref.replace(/^refs\/(heads|remotes\/origin)\//, ''), commit: await git(repo, ['rev-parse', '--verify', `${ref}^{commit}`], signal) }; } catch {}
  }
  throw new Error('The repository needs a local default branch (main, master, or origin/HEAD).');
}
export async function workdir(worktree: string, subdir: string): Promise<string> {
  const root = await realpath(worktree); const cwd = await realpath(resolve(root, subdir)); const rel = relative(root, cwd);
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('The project subdirectory must stay inside its worktree.');
  return cwd;
}
export async function ensureWorktree(project: Project, task: Task, signal: AbortSignal): Promise<void> {
  const path = task.worktree!;
  let exists = false; try { await stat(path); exists = true; } catch (error) { if ((error as any).code !== 'ENOENT') throw error; }
  if (exists) {
    const entries = await git(project.repo, ['worktree', 'list', '--porcelain'], signal);
    const actual = await realpath(path);
    const match = entries.split('\n\n').find(entry => entry.split('\n').includes(`worktree ${actual}`));
    if (!match || !match.split('\n').includes(`branch refs/heads/${task.branch}`)) throw new Error('The task worktree does not match its branch.');
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  let branchExists = false;
  try { await git(project.repo, ['show-ref', '--verify', `refs/heads/${task.branch}`], signal); branchExists = true; } catch {}
  await git(project.repo, ['worktree', 'add', ...(branchExists ? [path, task.branch!] : ['-b', task.branch!, path, task.base!])], signal);
}
export async function hasChanges(task: Task, signal: AbortSignal): Promise<boolean> {
  const head = await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
  const status = await git(task.worktree!, ['status', '--porcelain'], signal);
  return head !== task.base || Boolean(status);
}
export async function unlandedFiles(repo: string, base: string, task: Task, signal: AbortSignal): Promise<number> {
  const files = new Set<string>();
  if (task.branch) {
    const ref = 'refs/heads/' + task.branch;
    const tip = await git(repo, ['show-ref', '--verify', '--hash', ref], signal).catch(error => {
      signal.throwIfAborted();
      if (String(error).includes('not a valid ref')) return '';
      throw error;
    });
    if (tip && Number(await git(repo, ['rev-list', '--count', base + '..' + tip], signal)) > 0) {
      const diff = ['diff', '--no-renames', '--name-only', '-z'];
      const changed = new Set((await git(repo, [...diff, base + '...' + tip, '--'], signal)).split('\0').filter(Boolean));
      for (const file of (await git(repo, [...diff, base, tip, '--'], signal)).split('\0')) {
        if (changed.has(file)) files.add(file);
      }
    }
  }
  if (task.worktree && await stat(task.worktree).catch(error => { if (error.code !== 'ENOENT') throw error; })) {
    const status = await git(task.worktree, ['--no-optional-locks', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], signal);
    for (const entry of status.split('\0')) if (entry) files.add(entry.slice(3));
  }
  return files.size;
}
/** Snapshot current work, so an old diff cannot make a no-op retry look successful. */
export async function snapshot(task: Task, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  hash.update(await git(task.worktree!, ['rev-parse', 'HEAD'], signal));
  const result = await runProcess('git', ['diff', 'HEAD', '--binary', '--'], { cwd: task.worktree!, signal, stdout: chunk => { hash.update(chunk); } });
  if (result.exit) throw new Error(result.output);
  const files = await git(task.worktree!, ['ls-files', '--others', '--exclude-standard', '-z'], signal);
  for (const file of files.split('\0').filter(Boolean)) {
    hash.update(file);
    const path = join(task.worktree!, file);
    if ((await lstat(path)).isSymbolicLink()) hash.update(await readlink(path));
    else for await (const chunk of createReadStream(path)) { if (signal.aborted) throw signal.reason; hash.update(chunk); }
  }
  return hash.digest('hex');
}
export async function reviewFingerprint(task: Task, signal: AbortSignal) {
  const repo = task.worktree!;
  const commit = await git(repo, ['rev-parse', 'HEAD'], signal);
  const tree = await git(repo, ['rev-parse', commit + '^{tree}'], signal);
  const hash = createHash('sha256').update(task.base! + '\0' + tree + '\0');
  const result = await runProcess('git', ['diff', '--no-ext-diff', '--binary', task.base!, commit, '--'], {
    cwd: repo, signal, stdout: chunk => { hash.update(chunk); },
  });
  if (result.exit) throw new Error(result.output);
  const clean = !(await git(repo, ['status', '--porcelain', '--untracked-files=all'], signal));
  return { commit, clean, hash: hash.digest('hex') };
}

export async function diffBetween(task: Task, from: string, signal: AbortSignal, to = 'HEAD'): Promise<string> {
  let output = '';
  const result = await runProcess('git', ['diff', '--no-ext-diff', from, to, '--'], { cwd: task.worktree!, signal, stdout: chunk => { output += chunk; } });
  if (result.exit) throw new Error(result.output);
  return output;
}

export async function diff(task: Task, signal: AbortSignal): Promise<string> {
  let output = '';
  const result = await runProcess('git', ['diff', task.base!, '--'], { cwd: task.worktree!, signal, stdout: chunk => { output += chunk; } });
  if (result.exit) throw new Error(result.output);
  return output;
}

export async function changedFiles(task: Task, subdir: string, signal: AbortSignal): Promise<string[]> {
  const files = await git(task.worktree!, ['diff', '--name-only', '--no-renames', '-z', task.base!, '--'], signal);
  return files.split('\0').filter(Boolean).map(file => relative(subdir || '.', file));
}

export type DiffStats = { ok: boolean; files: { path: string; old_path?: string; status: string; added: number; removed: number; binary: boolean }[] };

export async function diffStats(task: Task, subdir: string, signal: AbortSignal): Promise<DiffStats> {
  try {
    const tree = task.worktree!, base = task.base!;
    if (!tree || !base) throw new Error();
    const records = async (args: string[]) => {
      const raw = await git(tree, args, signal);
      if (raw.includes('\uFFFD') || raw && !raw.endsWith('\0')) throw new Error();
      return raw ? raw.slice(0, -1).split('\0') : [];
    };
    const [names, counts, others] = await Promise.all([
      records(['diff', '--name-status', '-z', '-M', base, '--']),
      records(['diff', '--numstat', '-z', '-M', base, '--']),
      records(['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    const files: DiffStats['files'] = [];
    let i = 0, j = 0;
    const local = (path: string) => relative(subdir || '.', path);
    while (i < names.length) {
      const status = names[i++];
      if (!/^(?:[AMD]|R\d+)$/.test(status)) throw new Error();
      const old = status.startsWith('R') ? names[i++] : undefined;
      const path = names[i++];
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(counts[j++] ?? '');
      if (!path || !match || (match[1] === '-') !== (match[2] === '-')) throw new Error();
      if (old ? match[3] || counts[j++] !== old || counts[j++] !== path : match[3] !== path) throw new Error();
      const binary = match[1] === '-';
      files.push({ path: local(path), ...(old ? { old_path: local(old) } : {}), status: status[0], binary,
        added: binary ? 0 : Number(match[1]), removed: binary ? 0 : Number(match[2]) });
    }
    if (j !== counts.length) throw new Error();
    for (const path of others) {
      const file = join(tree, path);
      if (!path || !(await lstat(file)).isFile()) throw new Error();
      let added = 0, last = 10, binary = false;
      for await (const chunk of createReadStream(file, { signal })) {
        const bytes = chunk as Buffer;
        if (bytes.includes(0)) { binary = true; break; }
        for (const byte of bytes) if (byte === 10) added++;
        last = bytes[bytes.length - 1];
      }
      files.push({ path: local(path), status: 'A', added: added + Number(last !== 10), removed: 0, binary });
    }
    return { ok: true, files };
  } catch {
    signal.throwIfAborted();
    return { ok: false, files: [] };
  }
}
