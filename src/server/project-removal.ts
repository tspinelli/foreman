import { join } from 'node:path';
import { pathExists } from '../core/files.ts';
import { isSelfRepo } from '../core/task-notices.ts';
import type { ForemanStore, Project } from '../core/index.ts';
import { git } from '../worker/git.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import type { ReleaseManager } from '../worker/release.ts';
import type { Worker } from '../worker/index.ts';
import { machineLive } from './machine-page.ts';

export const isForemanProject = async ({ id, repo }: Project) => id === 'foreman' || await isSelfRepo(repo);
const stop = (message: string, href?: string) => ({ message, href });
export async function removalBlock(store: ForemanStore, project: Project, releases: ReleaseManager, download: { running: boolean }, worker?: Worker) {
  if (await isForemanProject(project)) return stop('The Foreman project cannot be removed.');
  const { id } = project, page = '/p/' + id, release = page + '/release', chat = page + '/chat';
  const tasks = await store.listTaskRecordsForDisplay(id);
  const working = (rows: typeof tasks) => {
    const live = worker?.live(), unreadable = store.unreadableTaskFolder(id), run = releases.runningBuild(id);
    for (const t of rows) {
      if (t.trying?.running || t.trying?.queued) return stop(`Finish Try it for “${t.title}” before removing this project.`, '/t/' + t.id);
      if (live?.active.includes(t.id) || !['done', 'cancelled'].includes(t.state) && !(t.backlog && ['inbox', 'queued'].includes(t.state)))
        return stop(`Move “${t.title}” to the backlog or finish or cancel it before removing this project.`, '/t/' + t.id);
      if (live?.chats.includes('task:' + t.id)) return stop(`Wait for the chat reply on “${t.title}” to finish.`, '/t/' + t.id + '#conversation');
    }
    if (live?.chats.includes('project:' + id)) return stop('Wait for the project chat reply to finish.', chat);
    if (releases.busy(id)) return stop(`Wait for ${run?.build ? 'release build ' + run.build : 'the release or file export'} to finish.`, release + (run ? '#' + run.anchor : ''));
    if (download.running) return stop('Wait for the project download to finish, or stop it before removing this project.', '/projects/new');
    if (unreadable) return stop(`Foreman could not read ${unreadable}. Repair the task file before removing this project.`, page);
  };
  const busy = working(tasks); if (busy) return busy;
  const root = join(worktreeRoot(await store.readSettings()), id);
  const copies: [string | undefined, string][] = tasks.map(t => [t.worktree, '/t/' + t.id]);
  copies.push([(await store.readChatSession(id))?.worktree, chat], [join(root, '_release'), release],
    [join(root, '_feature-release'), release + '#feature-release-status'], [join(store.cacheRoot, 'android-release-copies', id), release + '#android-release-status']);
  for (const [tree, href] of copies) try {
    if (!tree || !await pathExists(tree)) continue;
    if (await git(tree, ['--git-dir=.git', '--work-tree=.', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], AbortSignal.timeout(5000)))
      return stop(`Save the uncommitted work in ${tree} before removing this project.`, href);
  } catch { return stop(`Foreman could not check the working copy at ${tree}. Check it in Git before removing this project.`, href); }
  const rows = await store.listTaskRecordsForDisplay(id), { running, waiting } = await machineLive(store);
  const job = [...running, ...waiting].find(job => job.project === id || rows.some(t => t.id === job.task));
  return working(rows) ?? (job && stop(`Wait for “${job.label}” on Machine to finish before removing this project.`, '/machine'));
}
