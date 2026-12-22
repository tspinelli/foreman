import { environmentFailure, noteEnvironment } from './environment.ts';
import { isSelfRepo, postNotice, resolveNotices } from '../core/task-notices.ts';
import type { TaskInput } from '../core/types.ts';
import { checkEnvironment, environmentReport, namedFailures, ServerFailureOutput } from './busy-port.ts';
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

const tapSampleLimit = 8;
// Keep a small sample of TAP diagnostics even after later tests fill the runner's output tail.
function captureTapFailures(failures: string[], keepIdentities: boolean) {
  let pending = '', indent: string | undefined, index = -1;
  return (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!.slice(0, 2048);
    for (const raw of lines) {
      const line = raw.trimEnd();
      const heading = /^( *)not ok \d+\b/.exec(line);
      if (heading && (keepIdentities || failures.length < tapSampleLimit)) {
        index = failures.push(line.trimStart().slice(0, 2048)) - 1;
        indent = heading[1] + '  ';
      } else if (indent !== undefined && line.startsWith(indent)) {
        if (index >= tapSampleLimit && !line.trimStart().startsWith('location:')) continue;
        failures[index] = (failures[index] + '\n' + line.slice(indent.length - 2)).slice(0, 2048);
        if (line.trim() === '...') indent = undefined;
      } else {
        indent = undefined;
      }
    }
  };
}

export async function checkSuite(store: ForemanStore, project: Project, commit: string, slot: BuildRelease, signal: AbortSignal, keepIdentities = false) {
  const command = fullSuite(project);
  if (!command) return;
  const copy = await temporaryCopy(store, project, 'suite');
  try {
    await jobScope.run({ store, project: project.id, kind: 'prepare' }, () => git(project.repo, ['worktree', 'add', '--detach', copy, commit], signal));
    await shareFiles(project, copy, undefined, false, store);
    await prepareCopy(store, project, copy, { slotHeld: true, slot, signal });
    const cwd = await workdir(copy, project.subdir);
    const full = await planTests(store, { ...project, gates: { ...project.gates, tests_full_at_landing: true } }, cwd, [], signal, true);
    const failures: string[] = [];
    const startup = new ServerFailureOutput();
    const capture = () => {
      const tap = captureTapFailures(failures, keepIdentities), detect = startup.stream();
      return (chunk: string) => { tap(chunk); detect(chunk); };
    };
    const stdout = capture(), stderr = capture();
    const result = await guardReferences(project, () => runProcess('/bin/sh', ['-c', full?.command ?? command], { cwd, signal, slot, background: true, stdout, stderr,
      cleanup: { store, root: copy, log: line => store.changes.emit('warning', line) },
      job: checkJob(store, project.id, full?.command ?? command, { parallelFiles: full?.node?.concurrency }),
      env: { ...subscriptionEnvironment(), CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' } }));
    if (result.exit) {
      stdout('\n'); stderr('\n');
      if (startup.failure) {
        const { message } = await checkEnvironment(store, startup.failure);
        throw new Error(environmentReport(message, namedFailures(result.output + '\n' + failures.join('\n'), [copy, cwd])));
      }
      const problems = problemLines(result.output, [copy, cwd]).slice(0, 15);
      const locations = [...result.output.matchAll(/^\s*(?:test at |location: ['"]?)(?:file:\/\/)?(.+?):\d+(?::\d+)?['"]?\s*$/gm)]
        .map(match => match[1].replace(cwd + '/', ''));
      const detail = [...new Set([...locations, ...problems])].slice(0, 20).join('\n') || 'Exited with status ' + result.exit + '.';
      if (cannotRun(result.output) || [126, 127].includes(result.exit)) throw new Error('Could not run the full suite. ' + detail);
      if (!failures.length) return detail;
      let tap = failures.join('\n\n');
      for (const root of [cwd, copy]) tap = tap.replaceAll('file://' + root + '/', '').replaceAll(root + '/', '');
      return tap;
    }
  } finally { await removeCopy(store, project, { worktree: copy, force: true }); }
}

function tapFailureKey(text: string, nightly = false) {
  const failures = [...text.matchAll(/^not ok \d+[^\S\n]*(.*)$/gm)];
  if (!failures.length) return;
  const identities = failures.map((failure, index) => {
    const diagnostics = text.slice(failure.index + failure[0].length, failures[index + 1]?.index);
    const location = /^[ \t]+location: (.+)$/m.exec(diagnostics)?.[1];
    const file = nightly ? location?.replace(/^['"]|['"]$/g, '').replace(/:\d+(?::\d+)?$/, '') : location;
    return JSON.stringify([failure[1], file ?? '']);
  });
  return identities.sort().join('\n');
}

export async function postSuiteFailureNotice(store: ForemanStore, project: string, source: 'Nightly' | 'Pre-release',
  input: TaskInput, detail: string, at: number, night?: string) {
  const failures = [...detail.matchAll(/^not ok \d+(?:[ \t]+(?:-[ \t]*)?(.*))?$/gm)];
  const count = failures.length;
  const first = failures[0]?.[1]?.trim();
  const countLabel = count >= tapSampleLimit ? `at least ${count}` : String(count);
  return postNotice(store, project, { ...input, backlog: true }, input.title + (tapFailureKey(detail, true) ?? detail), undefined, at, {
    kind: source === 'Nightly' ? 'nightly' : 'pre-release',
    level: source === 'Nightly' ? 'suggestion' : 'needs-you',
    night,
    plain: {
      title: count ? `${source} tests: ${countLabel} failing` : input.title,
      why: first ? `The first reported failure was “${first}”.` : 'The full test suite reported failures.',
      action: 'Add to backlog',
    },
  });
}

export async function reportSuiteFailure(store: ForemanStore, project: Project, commit: string, detail: string, source: 'Nightly' | 'Pre-release', signal: AbortSignal, night?: string) {
  const failedAt = Date.now();
  const issue = await environmentFailure(detail);
  if (issue) throw issue;
  const tasks = await store.listTasks(project.id);
  const title = source + ' tests failed';
  const key = tapFailureKey(detail);
  const self = await isSelfRepo(project.repo);
  if (self && source === 'Nightly') {
    const tests = new Set(tapFailureKey(detail, true)?.split('\n'));
    await resolveNotices(store, project.id, 'nightly', request => tests.size
      ? !!tapFailureKey(request, true)?.split('\n').some(test => tests.has(test))
      : request.endsWith('\n\n' + detail));
  }
  if (tasks.some(task => task.title === title && !['done', 'cancelled'].includes(task.state)
    && (key ? tapFailureKey(task.request) === key : task.request.includes(detail)))) return;
  const landed = tasks.filter(task => task.landed_commit);
  const candidates = new Map(landed.map(task => [task.landed_commit, task]));
  const history = (await git(project.repo, ['rev-list', '--first-parent', '-100', commit], signal)).split('\n');
  const recent = history.flatMap(hash => candidates.get(hash) ?? []);
  const suspect = recent.find(task => task.files?.some(file => detail.includes(file))) ?? recent[0];
  const input = { title, request: [
    'Investigate the full-suite failures at ' + commit + '.',
    suspect ? 'Start with ' + suspect.id + ' (' + suspect.title + '), the most likely landed task based on the failure and recent landings.' : 'No recent Foreman landing was found on this revision.',
    detail,
  ].join('\n\n') };
  if (self) {
    return postSuiteFailureNotice(store, project.id, source, input, detail, failedAt, night);
  }
  await store.createTask(project.id, input);
}

export async function reportNightlyResult(store: ForemanStore, project: Project, commit: string, detail: string | undefined, signal: AbortSignal, night?: string) {
  signal.throwIfAborted();
  if (detail) await reportSuiteFailure(store, project, commit, detail, 'Nightly', signal, night);
  else if (await isSelfRepo(project.repo)) await resolveNotices(store, project.id, 'nightly');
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

  get running() { return Boolean(this.#job); }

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
          const detail = await checkSuite(store, project, commit, slot, signal, await isSelfRepo(project.repo));
          await reportNightlyResult(store, project, commit, detail, signal, day);
          await atomicWrite(receipt, day);
        }, undefined, 'wait', project.id, 'the nightly test suite for ' + project.id);
      } catch (error) {
        if (signal.aborted) return;
        await atomicWrite(receipt, day);
        noteEnvironment(store, 'Nightly tests for ' + project.id, error);
        store.changes.emit('warning', 'Nightly tests for ' + project.id + ': ' + (error as Error).message);
      }
    }
  }
}
