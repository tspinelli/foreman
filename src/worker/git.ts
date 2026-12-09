import { mkdir, realpath, stat, lstat, readlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { agentsMayRead } from '../core/secrets.ts';
import { changedLines } from '../core/review-rounds.ts';
import type { Project, Task } from '../core/index.ts';
import { jobScope, type Job } from './job-needs.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export const GIT_PINS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

export function streamGit(cwd: string, args: string[], signal: AbortSignal, stdout: (chunk: string) => void) {
  return runProcess('git', [...GIT_PINS, ...args], { cwd, signal, stdout });
}

export async function git(repo: string, args: string[], signal: AbortSignal, timeout = 20000, input?: string): Promise<string> {
  let stdout = '';
  let pushOutput = '';
  const fullOutput = args.includes('-z') || args[0] === 'rev-list' || args[0] === 'for-each-ref';
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const command = ['-C', repo, ...GIT_PINS, ...args];
  const result = await runProcess('git', command, { cwd: repo, signal: combined, input, env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false' }, stderr: chunk => { if (args[0] === 'push') pushOutput += chunk; }, stdout: chunk => { if (args[0] === 'push') pushOutput += chunk; stdout = fullOutput ? stdout + chunk : (stdout + chunk).slice(-262144); } });
  if (result.exit) throw new Error([pushOutput.trim() || result.output.trim(), combined.aborted ? String(combined.reason) : ''].filter(Boolean).join('\n') || `git ${args[0]} failed`);
  return args.includes('-z') ? stdout : stdout.trim();
}
export const preparationGit = (repo: string, args: string[], signal: AbortSignal, step = args[0]) =>
  git(repo, args, signal).catch(error => {
    signal.throwIfAborted();
    throw new Error(`Git ${step} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });
// The build after the one recorded on the base branch; undefined when there is none.
export async function nextBuild(repo: string, base = '', subdir = ''): Promise<string | undefined> {
  const signal = AbortSignal.timeout(5000);
  try {
    let ref: string;
    try { ref = await git(repo, ['rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`], signal); } catch { ref = await baseHead(repo, signal, base); }
    const current = await buildNumber(repo, ref, signal, subdir);
    return current === undefined ? undefined : String(current + 1);
  } catch { return undefined; }
}
/** The build number recorded at a commit, with Xcode taking precedence over BUILD. */
export async function buildNumber(repo: string, ref: string, signal: AbortSignal, subdir = ''): Promise<number | undefined> {
  let found = '';
  try { found = await git(repo, ['grep', '-h', '-o', '-E', 'CURRENT_PROJECT_VERSION = [0-9]+', ref, '--', '*.pbxproj'], signal); } catch {}
  const current = Math.max(...[...found.matchAll(/\d+/g)].map(m => Number(m[0])));
  if (Number.isFinite(current)) return current;
  try {
    const value = await git(repo, ['cat-file', 'blob', `${ref}:${join(subdir, 'BUILD')}`], signal);
    const build = Number(value);
    return /^\d+$/.test(value) && Number.isSafeInteger(build) ? build : undefined;
  } catch { return undefined; }
}

export async function featureHead(repo: string, branch: string, signal: AbortSignal): Promise<string> {
  const tracking = 'refs/remotes/origin/' + branch;
  await git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', 'refs/heads/' + branch + ':' + tracking], signal);
  return git(repo, ['rev-parse', '--verify', tracking + '^{commit}'], signal);
}

export async function baseHead(repo: string, signal: AbortSignal, preferred = ''): Promise<string> {
  return (await resolveBase(repo, signal, preferred)).commit;
}

export class TaskRangeError extends Error {}

/** Find the best ancestor shared with either current tip of the configured base. */
async function reviewRange(repo: string, preferred: string | undefined, signal: AbortSignal, head = 'HEAD', feature?: string) {
  const run = (args: string[]) => git(repo, args, signal);
  let name = feature ?? (preferred || '');
  const problem = (why: string) => new TaskRangeError(`Foreman can't tell where this task's work starts on ${name || 'the project base'}. ${why} Check that the configured base exists and the task branch has the intended history, then choose Try again.`);
  try {
    if (!name) name = (await resolveBase(repo, signal, '', true)).name;
    const local = 'refs/heads/' + name, remote = 'refs/remotes/origin/' + name;
    const refs = await run(['for-each-ref', '--format=%(refname) %(objectname)', ...(feature ? [remote] : [local, remote])]);
    const tips = refs.split('\n').flatMap(line => {
      const [ref, sha] = line.split(' ');
      return ref === local || ref === remote ? [sha] : [];
    });
    if (!tips.length) throw problem(feature ? `origin/${name} is missing.` : `Neither ${name} nor origin/${name} exists in this repository.`);
    const bases = await run(['merge-base', '--all', head, ...tips]);
    if (bases.includes('\n')) throw problem('The branch and base have multiple possible fork points.');
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(bases)) return { fork: bases, tips, name };
    throw problem('The branch and base have no common ancestor.');
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TaskRangeError) throw error;
    if (!name) throw problem('Foreman could not find the default base branch.');
    if (error instanceof Error && error.message === 'git merge-base failed') throw problem('The branch and base have no common ancestor.');
    throw problem('Git could not read the branch or base history.');
  }
}

export async function forkPoint(cwd: string, head: string, baseName: string | undefined, signal: AbortSignal, feature?: string) {
  return (await reviewRange(cwd, baseName, signal, head, feature)).fork;
}

/** Stream each range through Git so binary patches and large histories stay out of JS memory. */
async function patchIds(repo: string, revisions: string[], signal: AbortSignal) {
  const command = 'git ' + GIT_PINS.join(' ');
  const script = `${command} log --format="commit %H" --no-merges --patch --binary --no-renames --no-ext-diff --no-textconv --no-color "$@" -- | ${command} patch-id --stable`;
  let output = '';
  const result = await runProcess('/bin/bash', ['-o', 'pipefail', '-c', script, 'patch-ids', ...revisions], {
    cwd: repo, signal, stdout: chunk => { output += chunk; },
  });
  if (result.exit) throw new Error(result.output);
  return output.trim().split('\n').filter(Boolean).map(line => line.split(' '));
}

export async function checkAbsorbedWork(task: Task, range: Awaited<ReturnType<typeof reviewRange>>, head: string, signal: AbortSignal, taskBranches?: string[]) {
  if (range.fork === head) return;
  const repo = task.worktree!;
  const run = (args: string[]) => git(repo, args, signal);
  const candidates = new Set((await run(['rev-list', head, '^' + range.fork])).split('\n'));
  const copied = task.from_branch_copied;
  // The receipt identifies the approved patches even if another branch also carries them.
  let taskPatches: string[][] | undefined;
  if (copied?.commits) {
    const approved = new Set((await patchIds(repo, ['--max-count=' + copied.commits, copied.head], signal)).map(([id]) => id));
    taskPatches = await patchIds(repo, [range.fork + '..' + head], signal);
    for (const [id, sha] of taskPatches) if (approved.has(id)) candidates.delete(sha);
  }
  const fail = async (source: string, sha: string, onBase = false) => {
    const subject = await run(['show', '-s', '--format=%s', sha]);
    const opening = `This task's branch also contains work from ${source}: ${sha.slice(0, 12)} ${subject}.`;
    if (!onBase && taskBranches && !taskBranches.includes(source)) {
      throw new TaskRangeError(`${opening} ${source} is not the branch of any Foreman task in this project. Do not land that branch. Remove its work from this task, then choose Try again.`);
    }
    const reason = onBase ? `The same patch is already on the current base ${range.name}.` : `That commit or its patch comes from another task and is outside the current base ${range.name}.`;
    const action = onBase ? 'Remove the duplicate commit' : `Remove the imported work from this task or land it on ${range.name} first`;
    const reminder = !onBase && taskBranches ? ` Check that ${source} is the branch of a real Foreman task in this project before landing it.` : '';
    throw new TaskRangeError(`${opening} ${reason} A reviewer would judge that work as part of this task. ${action}, then choose Try again.${reminder}`);
  };
  const sources = new Map<string, string[]>();
  const refs = await run(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', ...range.tips.map(tip => '--no-merged=' + tip), 'refs/heads/foreman/']);
  for (const line of refs.split('\n').filter(Boolean)) {
    const [branch, tip] = line.split(' ');
    if (branch === task.branch || branch === range.name || branch === copied?.branch) continue;
    const revisions = [tip, ...range.tips.map(base => '^' + base)];
    const commits = (await run(['rev-list', ...revisions])).split('\n');
    // A second task may have started on top of us. Its shared SHAs are not evidence of an import.
    if (!commits.includes(head)) {
      const shared = commits.find(sha => candidates.has(sha));
      if (shared) await fail(branch, shared);
    } else revisions.push('^' + head);
    sources.set(branch, revisions);
  }
  for (const tip of range.tips) {
    if (tip !== range.fork) sources.set(tip, [range.fork + '..' + tip]);
  }
  if (!sources.size) return;
  const patches = new Map<string, string[]>();
  for (const [id, sha] of taskPatches ?? await patchIds(repo, [range.fork + '..' + head], signal)) {
    if (!candidates.has(sha)) continue;
    const matches = patches.get(id) ?? [];
    matches.push(sha); patches.set(id, matches);
  }
  for (const [source, revisions] of sources) {
    for (const [id, sha] of await patchIds(repo, revisions, signal)) {
      const candidate = patches.get(id)?.find(other => other !== sha);
      if (candidate) {
        const onBase = range.tips.includes(source);
        await fail(onBase ? range.name : source, candidate, onBase);
      }
    }
  }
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
export async function ensureWorktree(project: Project, task: Task, signal: AbortSignal, store?: Job['store']): Promise<void> {
  const path = task.worktree!;
  let exists = false; try { await stat(path); exists = true; } catch (error) { if ((error as any).code !== 'ENOENT') throw error; }
  if (exists) {
    const entries = await preparationGit(project.repo, ['worktree', 'list', '--porcelain'], signal, 'worktree list');
    const actual = await realpath(path);
    const match = entries.split('\n\n').find(entry => entry.split('\n').includes(`worktree ${actual}`));
    if (!match || !match.split('\n').includes(`branch refs/heads/${task.branch}`)) throw new Error('The task worktree does not match its branch.');
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  let branchExists = false;
  try { await git(project.repo, ['show-ref', '--verify', `refs/heads/${task.branch}`], signal); branchExists = true; } catch {}
  const add = () => preparationGit(project.repo, ['worktree', 'add', ...(branchExists ? [path, task.branch!] : ['-b', task.branch!, path, task.base!])], signal, 'worktree add');
  await (store ? jobScope.run({ store, project: project.id, kind: 'prepare' }, add) : add());
}
export async function hasChanges(task: Task, signal: AbortSignal, base = task.base): Promise<boolean> {
  const head = await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
  const status = await git(task.worktree!, ['status', '--porcelain'], signal);
  return head !== base || Boolean(status);
}
export async function taskHasChanges(task: Task, project: Project, signal: AbortSignal): Promise<boolean> {
  const fork = await forkPoint(task.worktree!, 'HEAD', project.base, signal, task.feature);
  return hasChanges(task, signal, fork);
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
  const result = await streamGit(task.worktree!, ['diff', '--no-ext-diff', 'HEAD', '--binary', '--'], signal, chunk => { hash.update(chunk); });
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
export async function reviewFingerprint(task: Task, baseName: string | undefined, signal: AbortSignal) {
  const repo = task.worktree!;
  const commit = await git(repo, ['rev-parse', 'HEAD'], signal);
  const range = await reviewRange(repo, baseName, signal, commit, task.feature);
  const tree = await git(repo, ['rev-parse', commit + '^{tree}'], signal);
  const hash = createHash('sha256').update(range.fork + '\0' + tree + '\0');
  const result = await streamGit(repo, ['diff', '--no-ext-diff', '--binary', range.fork, commit, '--'], signal, chunk => {
    hash.update(chunk);
  });
  if (result.exit) throw new Error(result.output);
  const clean = !(await git(repo, ['status', '--porcelain', '--untracked-files=all'], signal));
  return { ...range, commit, clean, hash: hash.digest('hex') };
}

export async function diffBetween(task: Task, project: Project, from: string, signal: AbortSignal, to?: string, zeroContext = false): Promise<string> {
  // A patch embedded in an agent prompt must respect the same read restrictions as its file tools.
  to ??= await git(task.worktree!, ['rev-parse', 'HEAD'], signal);
  const paths = await git(task.worktree!, ['diff', '--no-renames', '--name-only', '-z', from, to, '--'], signal);
  if (paths.includes('\uFFFD')) throw new Error('Foreman could not safely match a changed filename against the agent file access settings.');
  const share_agents = Object.fromEntries(Object.entries(project.share_agents ?? {}).map(([path, allow]) => [join(project.subdir, path), allow]));
  const access = { ...project, share_agents };
  const excluded = paths.split('\0').filter(path => path && !agentsMayRead(access, path)).map(path => ':(exclude,literal)' + path);
  let output = '';
  const result = await streamGit(task.worktree!, ['diff', '--no-ext-diff', '--no-textconv', ...(zeroContext ? ['--unified=0'] : []), from, to, '--', ...excluded], signal, chunk => { output += chunk; });
  if (result.exit) throw new Error(result.output);
  return output;
}

export async function reviewRoundChanges(task: Task, project: Project, previous: string, current: string, fork: string, signal: AbortSignal) {
  const previousFork = await forkPoint(task.worktree!, previous, project.base, signal, task.feature).catch(error => {
    if (error instanceof TaskRangeError) return undefined;
    throw error;
  });
  // A rewrite can leave an old review with no comparable base. The current task range is still valid.
  if (!previousFork) return {
    guidance: 'The previous task diff could not be reconstructed. Check the open findings against the current task diff.',
    lines: changedLines(await diffBetween(task, project, fork, signal, current, true)),
  };
  const delta = await diffBetween(task, project, previous, signal, current, true);
  const lines = changedLines(delta);
  if (previousFork === fork) return { guidance: 'What changed since then:\n' + delta, lines };

  // Both diffs end at the same tree. A new line is in scope only if this round and the task both changed it.
  const taskLines = changedLines(await diffBetween(task, project, fork, signal, current, true));
  for (const [file, ranges] of lines) {
    const overlaps: [number, number][] = [];
    for (const [start, end] of ranges) {
      for (const [first, last] of taskLines.get(file) ?? []) {
        if (first > end) break;
        if (start <= last) overlaps.push([Math.max(start, first), Math.min(end, last)]);
      }
    }
    lines.set(file, overlaps);
  }
  for (const file of taskLines.keys()) if (!lines.has(file)) lines.set(file, []);
  // Comparing the two heads directly here would present newly landed base work as a fix.
  const earlier = await diffBetween(task, project, previousFork, signal, previous);
  return { guidance: 'The base moved between reviews. Judge only the current task diff. Use this previous task diff to identify what the fix changed:\n' + earlier, lines };
}

export async function diff(task: Task, baseName: string | undefined, signal: AbortSignal): Promise<string> {
  const from = await forkPoint(task.worktree!, 'HEAD', baseName, signal, task.feature);
  let output = '';
  const result = await streamGit(task.worktree!, ['diff', '--no-ext-diff', from, '--'], signal, chunk => { output += chunk; });
  if (result.exit) throw new Error(result.output);
  return output;
}

export async function changedFilesFrom(task: Task, from: string, subdir: string, signal: AbortSignal): Promise<string[]> {
  const files = await git(task.worktree!, ['diff', '--name-only', '--no-renames', '-z', from, '--'], signal);
  return files.split('\0').filter(Boolean).map(file => relative(subdir || '.', file));
}

export async function changedFiles(task: Task, project: Project, signal: AbortSignal, subdir = project.subdir) {
  const fork = await forkPoint(task.worktree!, 'HEAD', project.base, signal, task.feature);
  return changedFilesFrom(task, fork, subdir, signal);
}

export type DiffStats = { ok: boolean; files: { path: string; old_path?: string; status: string; added: number; removed: number; binary: boolean }[] };

export async function diffStats(task: Task, subdir: string, signal: AbortSignal, base = task.base!): Promise<DiffStats> {
  try {
    const tree = task.worktree!;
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
