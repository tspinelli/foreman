import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { environmentFailure, noteEnvironment } from './environment.ts';
import { isSelfRepo, postNotice, resolveNotices } from '../core/task-notices.ts';
import type { TaskInput } from '../core/types.ts';
import { checkEnvironment, environmentReport, namedFailures, ServerFailureOutput } from './busy-port.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { atomicWrite, safePath, textFile } from '../core/files.ts';
import { guardReferences } from './references.ts';
import { shareFiles } from '../core/shared.ts';
import type { BuildRelease } from './build-queue.ts';
import { quoteCommand } from './build-errors.ts';
import { checkSandbox } from './check-sandbox.ts';
import { problemLines, cannotRun, fullSuitePassed } from './checks.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { fullSuite, gateScope } from './config.ts';
import { git, resolveBase, workdir } from './git.ts';
import { withHeavy } from './machine.ts';
import { prepareCopy } from './preparation.ts';
import { baselineCommand, cleanTree, failedTestFiles, nodeFailures, passedTree, planTests, type TestRun } from './related-tests.ts';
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

const unsafeRetryOutput = /^[ \t]*(?:Jest: (?:.*coverage threshold|Uncovered count .* exceeds .*threshold)|ERROR: Coverage .*threshold|No (?:tests|test files) found\b|# (?:tests 0|cancelled [1-9]\d*)\b|(?:[\u2500-\u257f]+ )?Unhandled Errors\b|(?:Killed|Terminated)(?:[ \t]*: ?\d+)?[ \t]*$)/im;
const chained = /[;&|\r\n]/;

function scopedCommand(command: string) {
  const scope = gateScope(command + ' {files}');
  return { folder: scope?.dir ?? '.', tool: scope?.tool.slice(0, -' {files}'.length) ?? command };
}

type NativeRunner = 'Jest' | 'Vitest';
const jest = /^(?:npx )?(?:[\w./-]+\/)?jest(?: --(?:config[ =][\w./-]+|maxWorkers[ =][\d%]+|bail(?:[ =]\d+)?|ci|runInBand|coverage|passWithNoTests|silent|no-cache))*$/;
const vitest = /^(?:npx )?(?:[\w./-]+\/)?vitest(?: run| --run)?(?: --(?:config[ =][\w./-]+|maxWorkers[ =]\d+|coverage|passWithNoTests|no-file-parallelism))*$/;

async function releaseRepeat(run: TestRun, configured: string, cwd: string) {
  const { folder, tool } = scopedCommand(configured);
  if (folder !== (run.folder ?? '.') || folder.startsWith('/') || folder.split('/').includes('..') || chained.test(tool)) return;
  const npm = /^npm\s+(?:run(?:-script)?\s+([\w:.-]+)|test)(?:\s+--[ \t]+(.+))?$/.exec(tool);
  let script: string | undefined;
  try {
    if (npm) {
      const name = npm[1] ?? 'test';
      const { scripts } = JSON.parse(await readFile(await safePath(cwd, folder, 'package.json'), 'utf8'));
      if (typeof scripts?.[name] !== 'string' || chained.test(scripts[name]) || scripts['pre' + name] || scripts['post' + name]) return;
      script = scripts[name];
    }
  } catch { return; }

  if (run.node?.retryFile) {
    const repeatFile = run.node.retryFile;
    return { commands: (files: string[]) => files.map(file => ({ command: repeatFile(file), files: [file] })) };
  }
  const executed = scopedCommand(run.command).tool;
  const nativeTool = script === undefined ? executed : script.trim() + (npm?.[2] ? ' ' + npm[2] : '');
  const runner: NativeRunner | undefined = jest.test(nativeTool.replace(/[ \t]+/g, ' ')) ? 'Jest' : vitest.test(nativeTool) ? 'Vitest' : undefined;
  if (run.native && runner) {
    // Append selection to the full-suite command, including its npm environment and runner options.
    const forward = npm && !/\s--\s/.test(executed) ? ' --' : '';
    const selector = runner === 'Jest' ? ' --runTestsByPath' : '';
    const template = run.command + forward + selector + ' {files}';
    const selection = { ...run, node: undefined, nativeTemplate: template };
    return { runner, commands: (files: string[]) => [{ command: baselineCommand(selection, files, template)!, files }] };
  }
  if (run.node && /^(?:[\w./-]+\/)?node --test --test-reporter=tap(?: --test-concurrency[ =]\d+)?$/.test(executed)) {
    return { commands: (files: string[]) => files.map(file => ({ command: run.command + ' -- ' + quoteCommand(relative(folder, file)), files: [file] })) };
  }
}

function nativeSuiteTotals(output: string, runner: NativeRunner) {
  const summaries = [...output.matchAll(runner === 'Jest' ? /^[ \t]*Test Suites:[ \t]+([^\r\n]+)$/gm : /^[ \t]*Test Files[ \t]+([^\r\n]+)$/gm)];
  if (summaries.length !== 1) return;
  const summary = runner === 'Jest' ? /^((?:\d+ (?:failed|passed|skipped), )+)(\d+)(?: of (\d+))? total\s*$/
    : /^((?:\d+ (?:failed|passed|skipped)(?: \| )?)+)\s+\((\d+)\)\s*$/;
  const complete = summary.exec(summaries[0][1]);
  if (!complete) return;
  const counts = Object.fromEntries([...complete[1].matchAll(/(\d+) (failed|passed|skipped)/g)].map(([, count, label]) => [label, Number(count)]));
  const { failed = 0, passed = 0, skipped = 0 } = counts;
  if (complete[3] !== undefined && failed + passed !== Number(complete[2])) return;
  if (failed + passed + skipped === Number(complete[3] ?? complete[2])) return { failed, passed, skipped };
}

function completeFailedFiles(run: TestRun, output: string, cwd: string, truncated: boolean, runner?: NativeRunner) {
  const files = failedTestFiles(run, output, cwd);
  if (!files.length) return [];
  if (runner) {
    if (nativeSuiteTotals(output, runner)?.failed !== files.length) return [];
    if (runner === 'Jest') {
      const headings = new Set([...output.matchAll(/^[ \t]*FAIL[ \t]+([^\r\n]+)$/gm)]
        .map(([, heading]) => heading.trim().replace(/ \(\d+(?:\.\d+)? s\)$/, '')));
      if (headings.size !== files.length || files.some(file => !headings.has(relative(run.folder ?? '.', file)))) return [];
    }
    // Vitest treats a file argument as a substring filter.
    if (runner === 'Vitest' && run.files.some(other => !files.includes(other) &&
      files.some(file => other.includes(relative(run.folder ?? '.', file))))) return [];
    return files;
  }
  // Node counts failed tests, not files. Require every failure to have a parsed identity.
  const totals = [...output.matchAll(/^# fail (\d+)[ \t]*\r?$/gm)];
  const count = totals.reduce((sum, match) => sum + Number(match[1]), 0);
  return !truncated && count === nodeFailures(run, output, cwd).length ? files : [];
}

function suiteFailure(result: { exit: number; output: string; failures: string[] }, copy: string, cwd: string) {
  const { output, failures } = result;
  const problems = problemLines(output, [copy, cwd]).slice(0, 15);
  const locations = [...output.matchAll(/^\s*(?:test at |location: ['"]?)(?:file:\/\/)?(.+?):\d+(?::\d+)?['"]?\s*$/gm)]
    .map(match => match[1].replace(cwd + '/', ''));
  const detail = [...new Set([...locations, ...problems])].slice(0, 20).join('\n') || 'Exited with status ' + result.exit + '.';
  if (cannotRun(output) || [126, 127].includes(result.exit)) throw new Error('Could not run the full suite. ' + detail);
  if (!failures.length) return detail;
  let tap = failures.join('\n\n');
  for (const root of [cwd, copy]) tap = tap.replaceAll('file://' + root + '/', '').replaceAll(root + '/', '');
  return tap;
}

export async function checkSuite(store: ForemanStore, project: Project, commit: string, slot: BuildRelease, signal: AbortSignal, keepIdentities = false,
  release?: { progress: (message: string) => void; note: (message: string) => void }) {
  const command = fullSuite(project);
  if (!command) return;
  const receipt = 'release:' + commit;
  const tree = release && await git(project.repo, ['rev-parse', commit + '^{tree}'], signal);
  if (release && tree && await passedTree(store, project, tree, false, receipt)) {
    release.note('The full test suite already passed on this commit, so it was not run again.');
    return;
  }
  const copy = await temporaryCopy(store, project, 'suite');
  try {
    await jobScope.run({ store, project: project.id, kind: 'prepare' }, () => git(project.repo, ['worktree', 'add', '--detach', copy, commit], signal));
    await shareFiles(project, copy, undefined, false, store);
    await prepareCopy(store, project, copy, { slotHeld: true, slot, signal });
    const cwd = await workdir(copy, project.subdir);
    const full = await planTests(store, { ...project, gates: { ...project.gates, tests_full_at_landing: true } }, cwd, [], signal, true);
    const sandbox = await checkSandbox(store.root, Number(process.env.FOREMAN_PORT ?? 4317), project.gates?.sandbox);
    const run = async (testCommand: string) => {
      const failures: string[] = [];
      const startup = new ServerFailureOutput();
      let unsafe = false, length = 0;
      const capture = () => {
        const tap = captureTapFailures(failures, keepIdentities), detect = startup.stream();
        let pending = '';
        return (chunk: string) => {
          tap(chunk); detect(chunk);
          if (!release || unsafe) return;
          length += chunk.length;
          const lines = (pending + chunk).split('\n');
          pending = lines.pop()!.slice(0, 4096);
          unsafe = unsafeRetryOutput.test(stripVTControlCharacters(lines.join('\n')));
        };
      };
      const stdout = capture(), stderr = capture();
      const result = await guardReferences(project, () => runProcess('/bin/sh', ['-c', testCommand], { cwd, signal, slot, background: true, stdout, stderr, sandbox,
        cleanup: { store, root: copy, log: line => store.changes.emit('warning', line) },
        job: checkJob(store, project.id, testCommand, { parallelFiles: full?.node?.concurrency }),
        env: { ...subscriptionEnvironment(), CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false' } }));
      if (result.exit || release) { stdout('\n'); stderr('\n'); }
      if (result.exit && startup.failure) {
        const { message } = await checkEnvironment(store, startup.failure);
        throw new Error(environmentReport(message, namedFailures(result.output + '\n' + failures.join('\n'), [copy, cwd])));
      }
      // The runner keeps the last 64 KiB of output.
      return { ...result, failures, unsafe: unsafe || Boolean(startup.failure), truncated: length > 65536 };
    };
    release?.progress('Running the full test suite');
    const result = await run(full?.command ?? command);
    if (release) signal.throwIfAborted();
    if (result.exit) {
      const detail = suiteFailure(result, copy, cwd);
      if (!release || !full || result.exit !== 1 || result.incomplete || result.unsafe) return detail;
      const retry = await releaseRepeat(full, command, cwd);
      if (!retry) return detail;
      const files = completeFailedFiles(full, stripVTControlCharacters(result.output), cwd, result.truncated, retry.runner);
      if (!files.length) return detail;
      release.progress(`Repeating ${files.length} failed test file${files.length === 1 ? '' : 's'}`);
      const repeatFailures: string[] = [];
      for (const attempt of retry.commands(files)) {
        const repeated = await run(attempt.command);
        signal.throwIfAborted();
        const output = stripVTControlCharacters(repeated.output);
        // Node repeats one file per invocation, so a positive TAP count proves that file ran.
        const totals = retry.runner && nativeSuiteTotals(output, retry.runner);
        const allRan = retry.runner ? totals && totals.passed === attempt.files.length && !totals.failed && !totals.skipped
          : /^# pass [1-9]\d*[ \t]*\r?$/m.test(output);
        if (!allRan || repeated.incomplete || repeated.unsafe || !fullSuitePassed(repeated)) {
          repeatFailures.push(`Repeating ${attempt.files.join(', ')} did not pass.\n` + (repeated.exit ? suiteFailure(repeated, copy, cwd) : detail));
        }
      }
      if (repeatFailures.length) return repeatFailures.join('\n');
      await store.recordLoadFlaky(project.id, files, '');
      release.note(files.map(file => file + ' failed once and passed when repeated.').join('\n'));
    } else if (!release || result.incomplete || result.unsafe || !fullSuitePassed(result)) {
      return;
    }
    if (tree && tree === await cleanTree(copy, signal)) await passedTree(store, project, tree, true, receipt);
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
