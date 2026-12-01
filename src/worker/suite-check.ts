import type { ForemanStore, Project, Task } from '../core/index.ts';
import { atomicWrite, textFile } from '../core/files.ts';
import { guardReferences } from './references.ts';
import { shareFiles } from '../core/shared.ts';
import type { BuildRelease } from './build-queue.ts';
import { problemLines, cannotRun } from './checks.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { fullSuite } from './config.ts';
import { git, resolveBase, workdir } from './git.ts';
import { withHeavy } from './machine.ts';
import { prepareCopy } from './preparation.ts';
import { planTests } from './related-tests.ts';
import { checkJob, jobScope } from './job-needs.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export async function checkSuite(store: ForemanStore, project: Project, commit: string, slot: BuildRelease, signal: AbortSignal) {
  const command = fullSuite(project);
  if (!command) return;
  const copy = await temporaryCopy(store, project, 'suite');
  try {
    await jobScope.run({ store, project: project.id, kind: 'prepare' }, () => git(project.repo, ['worktree', 'add', '--detach', copy, commit], signal));
    await shareFiles(project, copy, undefined, false, store);
    await prepareCopy(store, project, copy, { slotHeld: true, slot, signal });
    const cwd = await workdir(copy, project.subdir);
    const full = await planTests(store, { ...project, gates: { ...project.gates, tests_full_at_landing: true } }, cwd, [], signal, true);
    const result = await guardReferences(project, () => runProcess('/bin/sh', ['-c', full?.command ?? command], { cwd, signal, slot, background: true, job: checkJob(store, project.id, full?.command ?? command, { parallelFiles: full?.node?.concurrency }),
      env: { ...subscriptionEnvironment(), CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' } }));
    if (result.exit) {
      const problems = problemLines(result.output, [copy, cwd]).slice(0, 15);
      const locations = [...result.output.matchAll(/^\s*(?:test at |location: ['"]?)(?:file:\/\/)?(.+?):\d+(?::\d+)?['"]?\s*$/gm)]
        .map(match => match[1].replace(cwd + '/', ''));
      const detail = [...new Set([...locations, ...problems])].slice(0, 20).join('\n') || 'Exited with status ' + result.exit + '.';
      if (cannotRun(result.output) || [126, 127].includes(result.exit)) throw new Error('Could not run the full suite. ' + detail);
      return detail;
    }
  } finally { await removeCopy(store, project, { worktree: copy, force: true }); }
}

export async function reportSuiteFailure(store: ForemanStore, project: Project, commit: string, detail: string, source: 'Nightly' | 'Pre-release', signal: AbortSignal) {
  const tasks = await store.listTasks(project.id);
  const title = source + ' tests failed';
  if (tasks.some(task => task.title === title && task.request.includes(detail) && !['done', 'cancelled'].includes(task.state))) return;
  const landed = tasks.filter(task => task.landed_commit);
  const candidates = new Map(landed.map(task => [task.landed_commit, task]));
  const history = (await git(project.repo, ['rev-list', '--first-parent', '-100', commit], signal)).split('\n');
  const recent = history.flatMap(hash => candidates.get(hash) ?? []);
  const suspect = recent.find(task => task.files?.some(file => detail.includes(file))) ?? recent[0];
  await store.createTask(project.id, { title, request: [
    'Investigate the full-suite failures at ' + commit + '.',
    suspect ? 'Start with ' + suspect.id + ' (' + suspect.title + '), the most likely landed task based on the failure and recent landings.' : 'No recent Foreman landing was found on this revision.',
    detail,
  ].join('\n\n') });
}

export class NightlySuite {
  #job?: Promise<void>;
  #controller?: AbortController;
  #next = 0;

  pump(store: ForemanStore, tasks: Task[], idle: () => boolean, now = new Date()) {
    if (this.#job && !idle()) this.#controller?.abort();
    if (this.#job || now.getHours() >= 6 || now.getTime() < this.#next || !idle()) return;
    this.#next = now.getTime() + 60000;
    const signal = (this.#controller = new AbortController()).signal;
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
    this.#job = this.#run(store, tasks, idle, day, signal).catch(error => {
      if (!signal.aborted) store.changes.emit('warning', 'Nightly tests: ' + (error as Error).message);
    }).finally(() => { this.#job = undefined; });
    return this.#job;
  }

  async stop() { this.#controller?.abort(); await this.#job; }

  async #run(store: ForemanStore, tasks: Task[], idle: () => boolean, day: string, signal: AbortSignal) {
    for (const project of await store.listProjects()) {
      if (!idle() || signal.aborted) return;
      if (!fullSuite(project) || tasks.some(task => task.project === project.id && task.trying?.running)) continue;
      const receipt = await store.path('cache', 'nightly-suite', project.id + '.txt');
      if (await textFile(receipt, '') === day) continue;
      try {
        await withHeavy(store, 'maintenance', 'nightly tests for ' + project.id, signal, async slot => {
          if (!idle()) return;
          const base = await resolveBase(project.repo, signal, project.base);
          const remote = await git(project.repo, ['rev-parse', '--verify', 'refs/remotes/origin/' + base.name], signal).catch(() => undefined);
          const localIncludesRemote = remote && await git(project.repo, ['merge-base', '--is-ancestor', remote, base.commit], signal).then(() => true, () => false);
          const commit = remote && !localIncludesRemote ? remote : base.commit;
          const detail = await checkSuite(store, project, commit, slot, signal);
          signal.throwIfAborted();
          if (detail) await reportSuiteFailure(store, project, commit, detail, 'Nightly', signal);
          await atomicWrite(receipt, day);
        }, undefined, 'wait', project.id);
      } catch (error) {
        if (signal.aborted) return;
        await atomicWrite(receipt, day);
        store.changes.emit('warning', 'Nightly tests for ' + project.id + ': ' + (error as Error).message);
      }
    }
  }
}
