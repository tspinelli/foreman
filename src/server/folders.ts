import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ForemanError, type Project, type Settings, type Task } from '../core/types.ts';
import { fileList } from '../core/validation.ts';
import { directoryInside, insideRoot, worktreeRoot } from '../worker/cleanup.ts';

export async function terminalFolderAllowed(settings: Settings, projects: Pick<Project, 'repo'>[], path: unknown) {
  if (typeof path !== 'string') return false;
  for (const root of [worktreeRoot(settings), ...projects.map(project => project.repo)]) {
    if (await directoryInside(root, path)) return true;
  }
  return false;
}

export async function resolveTarget(settings: Settings, task: Pick<Task, 'worktree' | 'resolve_files'>) {
  const { worktree, resolve_files: files } = task;
  if (!worktree || !await directoryInside(worktreeRoot(settings), worktree)) {
    throw new ForemanError("Check the task's working folder. It must exist inside Foreman's worktrees folder.", 403);
  }
  if (!fileList(files) || !files.length) throw new ForemanError('This task has no saved conflict list. Open the task to see its current actions.', 403);
  for (const file of files) {
    if (!await insideRoot(worktree, join(worktree, file)).catch(() => false)) throw new ForemanError(`Check the location of ${file}. Foreman must be able to reach it inside the task’s working folder.`, 403);
  }
  return { worktree, files };
}

export async function conflictMarkers(worktree: string, files: string[]) {
  return Promise.all(files.map(async file => {
    const path = join(worktree, file);
    const entry = await lstat(path, { throwIfNoEntry: false });
    // Deleting a conflicted file can be the owner's resolution.
    if (!entry) return { file, markers: false };
    if (!entry.isFile()) throw new ForemanError(`Check ${file} in the working folder. Foreman can only stage individual files or their deletion.`, 403);
    const content = await readFile(path, 'utf8');
    return { file, markers: /^(<{7}|={7}|>{7})( |$)/m.test(content) };
  }));
}
