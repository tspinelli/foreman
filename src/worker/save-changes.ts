import { cp, mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import { oncePerRun, removeUnreadableShared } from '../core/shared.ts';
import type { Project, Task } from '../core/types.ts';
import { git } from './git.ts';

export const tempFolders = [/^tsx-\d+$/];

interface SaveHost {
  store: { getProject(id: string): Promise<Project>; path(...parts: string[]): Promise<string> };
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
}

export async function moveTempFiles(host: SaveHost, task: Task, files: string[], signal: AbortSignal, deleted: string[] = []) {
  const root = await host.store.path('cache', 'left-out', task.id);
  await mkdir(root, { recursive: true });
  // A later run may produce a different file at the same path.
  const folder = await mkdtemp(join(root, 'run-'));
  const moved: string[] = [];
  try {
    for (const file of files) {
      signal.throwIfAborted();
      const from = join(task.worktree!, file), to = join(folder, file);
      await mkdir(dirname(to), { recursive: true });
      try { await rename(from, to); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        const directory = file.endsWith('/');
        await cp(from, to, { verbatimSymlinks: true, recursive: directory });
        if (directory) await rm(from, { recursive: true }); else await unlink(from);
      }
      moved.push(file);
    }
    if (deleted.length) {
      for (let name = '.deleted-paths.json'; ; name = '_' + name) {
        try { await writeFile(join(folder, name), JSON.stringify(deleted) + '\n', { flag: 'wx' }); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
    }
  } finally {
    if (moved.length || deleted.length) {
      const summary = deleted.length ? `Foreman saved ${moved.length} probe files and recorded ${deleted.length} deleted paths in ${folder}.` : `Foreman left ${moved.length} temporary files out of the commit and moved them to ${folder}.`;
      await host.event(task.id, 'left-out', [summary, ...moved, ...deleted.map(file => 'Deleted by probe: ' + file)].join('\n'),
        { files: moved, ...(deleted.length ? { deleted } : {}) });
    }
  }
}

export async function saveRemainingChanges(host: SaveHost, task: Task, signal: AbortSignal) {
  const repo = task.worktree!;
  const run = (args: string[]) => git(repo, args, signal);
  let merging = false;
  try { await run(['rev-parse', '-q', '--verify', 'MERGE_HEAD']); merging = true; } catch {}
  if (merging) return;
  const project = await host.store.getProject(task.project);
  const shareEvent = oncePerRun(signal, text => host.event(task.id, 'share', text));
  for (const file of await removeUnreadableShared(project, repo, signal)) {
    await shareEvent(`Removed ${file} from the task copy because agents may not read it.`);
  }
  const status = await run(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']);
  if (!status) return;
  const candidates = status.split('\0').filter(entry => entry.startsWith('?? ')).map(entry => entry.slice(3))
    .filter(file => !file.endsWith('/') && file.split('/').slice(0, -1).some(dir => tempFolders.some(pattern => pattern.test(dir))));
  if (candidates.length) {
    const planned = new Set((task.files ?? []).flatMap(file => [normalize(file), join(project.subdir, file)]));
    const files = candidates.filter(file => !planned.has(file));
    if (files.length) await moveTempFiles(host, task, files, signal);
  }
  await run(['add', '--all']);
  if (!await run(['diff', '--cached', '--name-only', '-z'])) return;
  await run(['commit', '-m', `${task.jira_key ? `${task.jira_key}: ` : ''}${task.title}`]);
  await host.event(task.id, 'committed', 'Saved the remaining changes in a local commit.');
}
