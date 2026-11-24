import type { Task, Project } from '../core/index.ts';
import { git, resolveBase } from './git.ts';

export async function laterTasks(repo: string, commit: string, base: string, files: string[], signal: AbortSignal) {
  if (!files.length) return [];
  const log = await git(repo, ['--literal-pathspecs', 'log', '--format=%B', '-z', commit + '..' + base, '--', ...files], signal);
  return [...new Set(Array.from(log.matchAll(/^Foreman task ([a-z0-9]+-\d{4})$/gm), match => match[1]))];
}

export async function undoBase(project: Project, commit: string, signal: AbortSignal, fetch: boolean) {
  const base = await resolveBase(project.repo, signal, project.base);
  const run = (args: string[]) => git(project.repo, args, signal);
  const remotes = (await run(['remote'])).split('\n').filter(Boolean);
  const configured = await run(['config', '--get', `branch.${base.name}.remote`]).catch(() => '');
  const remote = remotes.includes(configured) ? configured : remotes.includes('origin') ? 'origin' : remotes[0];
  if (!remote) {
    // Without a push the landing lives on the task branch. Use it if the local base is behind.
    const localBehind = await run(['merge-base', '--is-ancestor', base.commit, commit]).then(() => true, () => false);
    return localBehind ? commit : base.commit;
  }
  if (!fetch) return run(['rev-parse', '--verify', `refs/remotes/${remote}/${base.name}`]).catch(() => base.commit);
  await run(['fetch', '--no-tags', remote, `refs/heads/${base.name}`]);
  return run(['rev-parse', 'FETCH_HEAD']);
}

export async function undoPreview(project: Project, task: Task, tasks: Task[]) {
  const commit = task.landed_commit;
  const blocked = (reason: string, manual = false) => ({ allowed: false, reason, manual });
  if (task.feature) return blocked('Undo the whole feature from its finish review.');
  if (task.build && task.feature_work?.action !== 'finish') return blocked(`This went out in build ${task.build}, so it can't be undone here.`, true);
  if (task.state !== 'done' || !commit || task.undone || task.reverts) return blocked('Only a landed change that still needs to ship can be undone here.');
  const existing = tasks.find(t => t.reverts?.task === task.id && t.state !== 'cancelled');
  if (existing) return { ...blocked('An undo task already exists. Open it to see its progress.'), existing: existing.id };
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) return blocked('The landing commit is missing. Make a task to investigate.', true);
  const signal = AbortSignal.timeout(15000);
  const run = (args: string[]) => git(project.repo, args, signal);
  if ((await run(['rev-list', '--parents', '-1', commit])).split(' ').length !== 2) return blocked('This landing has no single parent to revert. An agent can prepare the undo.', true);
  const files = (await run(['diff', '--no-renames', '--name-only', '-z', commit + '^', commit])).split('\0').filter(Boolean);
  const base = await undoBase(project, commit, signal, false);
  const later = await laterTasks(project.repo, commit, base, files, signal);
  const diff = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-z', commit, commit + '^', '--']);
  return { allowed: true, reason: '', later, diff };
}
