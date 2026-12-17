import { nodeExecutable } from '../core/node-runtime.ts';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { agentsMayRead, withheldPaths } from '../core/secrets.ts';
import { ForemanError, type Project } from '../core/types.ts';
import { blocked } from './research-files.ts';

export const within = (root: string, path: string) => {
  const name = relative(root, path);
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
};
export const relativeReferencePath = (path: string) =>
  Boolean(path && resolve('/', path) !== '/' && !isAbsolute(path) && !path.includes('\0') && !path.split('/').some(part => part === '..' || part.toLowerCase() === '.git'));
const permissionPattern = /[*?{}\[\]\\()\x00-\x1f\x7f]/;
export const referencePath = (path: string) => relativeReferencePath(path) && !permissionPattern.test(path);

export async function referenceRoot(project: Project) {
  const repo = await realpath(project.repo), root = resolve(repo, project.subdir);
  if (!within(repo, root) || await realpath(root) !== root) throw new ForemanError('Reference files must be inside the project checkout, without links.');
  return root;
}

type Issue = { path: string; kind: 'link' | 'private' | 'type' | 'missing' };
const issueText = ({ path, kind }: Issue) => {
  if (kind === 'link') return `${path} is a link. Reference paths and folders can't contain links.`;
  if (kind === 'private') return `${path} looks secret or is withheld from agents. Secret files such as .env can't be reference files. Move it out of the reference folder.`;
  if (kind === 'missing') return `Couldn't find ${path} in your checkout. Restore it or remove it from Reference folders and files.`;
  return `Use a regular file or folder for ${path}.`;
};

type Metadata = { directory: boolean; size?: bigint; mtime: bigint };
const metadata = (info: Awaited<ReturnType<typeof inspect>>): Metadata => ({
  directory: info.isDirectory(), ...(info.isFile() ? { size: info.size } : {}), mtime: info.mtimeNs,
});
const inspect = (path: string) => lstat(path, { bigint: true });
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const privateReference = (project: Project, path: string) => blocked(path) || !agentsMayRead(project, path);

/** Identify an unsafe path component before opening even the directory at the root of a walk. */
async function referenceInfo(root: string, path: string, project: Project) {
  if (!referencePath(path) || resolve(root, path) === root) throw new ForemanError('Reference paths must stay inside the project folder. Use names without permission pattern characters.');
  const normal = relative(root, resolve(root, path));
  let current = '';
  let info: Awaited<ReturnType<typeof inspect>> | undefined;
  for (const part of normal.split(sep)) {
    current = join(current, part);
    if (privateReference(project, current)) return { issue: { path: current, kind: 'private' } as Issue };
    info = await inspect(join(root, current)).catch(error => { if (!missing(error)) throw error; return undefined; });
    if (!info) return { issue: { path: normal, kind: 'missing' } as Issue };
    if (info.isSymbolicLink()) return { issue: { path: current, kind: 'link' } as Issue };
    if (!info.isDirectory() && (!info.isFile() || current !== normal)) return { issue: { path: current, kind: 'type' } as Issue };
  }
  return { info: info!, normal };
}

export async function walkReference(root: string, path: string, project: Project) {
  const entries = new Map<string, Metadata>();
  const issues: Issue[] = [];
  const addIssue = (path: string, kind: Issue['kind']) => {
    if (!issues.some(issue => issue.kind === kind)) issues.push({ path, kind });
  };
  const walk = async (name: string, info: Awaited<ReturnType<typeof inspect>>) => {
    if (info.isSymbolicLink()) return addIssue(name, 'link');
    if (privateReference(project, name)) return addIssue(name, 'private');
    if (!info.isFile() && !info.isDirectory()) return addIssue(name, 'type');
    entries.set(name, metadata(info));
    if (info.isDirectory()) for (const child of await readdir(join(root, name), { withFileTypes: true })) {
      const childPath = join(name, child.name);
      if (child.isSymbolicLink()) { addIssue(childPath, 'link'); continue; }
      if (privateReference(project, childPath)) { addIssue(childPath, 'private'); continue; }
      const stat = await inspect(join(root, childPath)).catch(error => { if (!missing(error)) throw error; });
      if (stat) await walk(childPath, stat);
      else addIssue(childPath, 'missing');
    }
  };
  const start = await referenceInfo(root, path, project);
  if (start.issue) issues.push(start.issue);
  else await walk(start.normal, start.info);
  return { entries, issues };
}

export class ReferenceError extends ForemanError {}

export function assertReferences(issues: Issue[]) {
  if (issues[0]) throw new ReferenceError(issueText(issues[0]));
}

export type ReferenceTarget = { path: string; target: string; link: string; folder: boolean };
export async function referenceTargets(project: Project, worktree?: string): Promise<ReferenceTarget[]> {
  if (!project.reference?.length) return [];
  const root = await referenceRoot(project);
  const copy = worktree ? resolve(worktree, project.subdir) : root;
  const targets = [];
  for (const path of project.reference) {
    const entry = await referenceInfo(root, path, project);
    if (entry.issue) continue;
    targets.push({ path: entry.normal, target: join(root, entry.normal), link: join(copy, entry.normal), folder: entry.info.isDirectory() });
  }
  return targets;
}

export async function referenceGuard(project?: Project) {
  if (!project?.reference?.length) return;
  const started = performance.now();
  const root = await referenceRoot(project);
  const snapshot = async () => {
    const entries = new Map<string, Metadata>();
    const issues: Issue[] = [];
    const parents = new Set<string>();
    for (const path of project.reference!) {
      const scan = await walkReference(root, path, project);
      for (const [name, info] of scan.entries) entries.set(name, info);
      issues.push(...scan.issues);
      const name = relative(root, resolve(root, path));
      if (scan.entries.get(name)?.directory === false) parents.add(dirname(name));
    }
    for (const parent of parents) entries.set(parent, metadata(await inspect(join(root, parent))));
    return { entries, issues };
  };
  const before = await snapshot();
  return {
    issues: before.issues,
    ms: Math.round(performance.now() - started),
    async check() {
      const after = await snapshot();
      for (const [name, info] of before.entries) {
        const next = after.entries.get(name);
        if (!next || info.directory !== next.directory || info.size !== next.size || info.mtime !== next.mtime) return name;
      }
      return after.issues[0]?.path ?? [...after.entries.keys()].find(name => !before.entries.has(name));
    },
  };
}

export const referenceChange = (path: string) =>
  `A command changed ${path} in your checkout's reference files. Foreman stopped this step. Reference files must not change.`;

export async function startReferenceGuard(project?: Project) {
  const guard = await referenceGuard(project);
  if (guard) assertReferences(guard.issues);
  return guard;
}

export async function referenceFailure(guard: Awaited<ReturnType<typeof startReferenceGuard>>) {
  if (!guard) return;
  try {
    const changed = await guard.check();
    if (changed) return referenceChange(changed);
  } catch (error) {
    return 'Foreman could not verify that the reference files were unchanged. ' + (error as Error).message;
  }
}

export async function guardReferences<T>(project: Project, run: () => Promise<T>): Promise<T> {
  const guard = await startReferenceGuard(project);
  try { return await run(); }
  finally { const failure = await referenceFailure(guard); if (failure) throw new ReferenceError(failure); }
}

const sqliteTool = 'mcp__foreman_sqlite__query';
export async function agentReferenceAccess(project: Project | undefined, worktree: string | undefined, writeRoots: string[]) {
  const guard = await startReferenceGuard(project);
  const targets = project ? await referenceTargets(project, worktree) : [];
  const locations = [...new Set(targets.flatMap(entry => [entry.target, entry.link]))];
  for (const { target, link } of targets) {
    // Permission patterns must describe literal files or folders, and no owner target may be in a write root.
    if (permissionPattern.test(link) || permissionPattern.test(target) || writeRoots.some(root => within(root, target) || within(target, root))) {
      throw new ForemanError(`Foreman could not give this run read-only access to ${target}. Check the reference path and the task copy location.`);
    }
  }
  const sqlite = targets.length && project ? {
    command: nodeExecutable(),
    args: [fileURLToPath(new URL('./research-sqlite.ts', import.meta.url)), await referenceRoot(project), JSON.stringify(targets), JSON.stringify(withheldPaths(project))],
  } : undefined;
  return {
    guard, locations, sqlite, roots: targets.map(entry => entry.target),
    links: targets.map(({ link, target }) => ({ link, target })),
    folders: targets.filter(entry => entry.folder).map(entry => entry.target),
    reads: targets.filter(entry => !entry.folder).map(entry => `Read(/${entry.target})`),
    deny: locations.flatMap(path => ['Edit', 'Write'].flatMap(tool => [`${tool}(/${path})`, `${tool}(/${path}/**)`])),
    tools: sqlite ? ',' + sqliteTool : '',
    codex: sqlite ? [
      '-c', 'mcp_servers.foreman_sqlite.tools={query={approval_mode="approve"}}',
      '-c', `mcp_servers.foreman_sqlite.command=${JSON.stringify(sqlite.command)}`,
      '-c', `mcp_servers.foreman_sqlite.args=${JSON.stringify(sqlite.args)}`,
    ] : [],
    prompt: sqlite ? '\n\nRead-only reference files are linked into the task copy. Their locations in the owner’s checkout: '
      + JSON.stringify(targets.map(({ path, target }) => ({ path, target })))
      + '. Query SQLite with the query tool. If the task needs to change any of them, do not try: stop and say plainly that reference files are not in git and can\'t be changed through Foreman.' : '',
  };
}
