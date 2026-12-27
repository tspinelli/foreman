import { evidenceFile } from '../core/failure-evidence.ts';
import { bugFix, compileSkip, passedCases, proofFailures, proofOutcome, proofRun, proofSkip, proofUnavailable, selectionSkip, unselectableTests, wrapperUnavailable } from './fix-proof.ts';
import { checkEnvironment, environmentReport, namedFailures, serverFailure } from './busy-port.ts';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent, ForemanStore, Gate, Project, Task, ReviewRecord } from '../core/index.ts';
import type { Context, CheckOrigin } from './index.ts';
import { nativeFingerprint, nativeBuilds, nativeChange, buildGatePatterns } from './build-copy.ts';
import { buildProblems } from './build-errors.ts';
import { gateCommand } from './config.ts';
import { planTests, failedTestFiles, cleanTree, passedTree, parallelFiles, testDetails, type TestRun } from './related-tests.ts';
import { cannotRun, checkLogOutput, failureHeadline, fullSuitePassed, problemLines, sortedFix, testFailure, unknownBaseline } from './checks.ts';
import { confirmationLimit, busyTestDetail, type Confirmation } from './test-isolation.ts';
import { formatFindings } from '../core/review-rounds.ts';
import { independenceText } from './reviews.ts';
import { firstLine, Interrupted } from './landing.ts';
import { MachineStillBusy } from './machine.ts';
import { releaseBlocksNewWork } from './task-shadow.ts';
import { git } from './git.ts';
import { TestsTimeout, releaseTaskSlotWait, startTestsRound } from './task-budget.ts';
import { taskForkPoint } from './feature-updates.ts';
import { picturesOnly, sortFailures, updateCommands, uiFile } from './snapshots.ts';
import { launchCommand, redact, runLaunchGate, type LaunchShell } from './launch-gate.ts';
import type { SimulatorRunner } from './launch-simulator.ts';

type VerifyHost = {
  store: ForemanStore;
  simulator: SimulatorRunner;
  releasing?: () => unknown;
  gateSave(ctx: Context, key: string, update: Partial<Gate>): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<unknown>;
  runReview(ctx: Context, project: Project, task: Task, cwd: string, gate: 'review' | 'security', round: number): Promise<ReviewRecord | undefined>;
  shell: LaunchShell;
  runCheck(ctx: Context, command: string, cwd: string, log: string, origin: CheckOrigin, subject?: string, tests?: TestRun, confirmFiles?: boolean, onFailure?: () => Promise<void>, testsGate?: boolean): Promise<{ exit: number; output: string; busy: boolean; incomplete?: boolean; proofMs?: number; detail: string; environment?: string; load_related?: Gate['load_related'] }>;
  stopScreenshots(ctx: Context, gate: string, reason: string, log?: string): Promise<never>;
  baselineProblems(ctx: Context, project: Project, task: Task, gate: Gate, files: string[], log: string, origin: CheckOrigin, at: string, tests?: TestRun, failed?: string[], exactCommand?: string): Promise<{ problems: string[]; unfinished?: number; unusable?: string; environment?: string; reused?: Gate['base_reused'] }>;
  confirmProblems(ctx: Context, command: string, cwd: string, log: string, output: string, roots: string[], added: string[], baseline: string[], project: Project, origin: CheckOrigin, retried?: { exit: number; output: string }, tests?: TestRun, busy?: boolean, testsGate?: boolean): Promise<Confirmation>;
  buildCommand(command: string, project: Project): unknown;
  updateScreenshots(ctx: Context, task: Task, gate: Gate, cwd: string, command: string, log: string, matches: ReturnType<typeof sortFailures>, tests?: TestRun, configured?: string): Promise<{ detail: string; output: string }>;
};

export async function evaluateGate(host: VerifyHost, ctx: Context, project: Project, task: Task, cwd: string, files: string[], gate: Gate,
  prepare: (ctx: Context) => Promise<unknown>, fail: () => Promise<void> = async () => {}) {
  const model = gate.key === 'review' || gate.key === 'security';
  let { command, reason } = model ? {} : gateCommand(project, gate, files);
  const landingFix = !model && task.worker?.landing_fix?.gate === gate.key ? task.worker.landing_fix : undefined;
  const landingCommand = landingFix?.command;
  if (landingCommand) command = landingCommand;
  const launch = gate.key === 'launch' ? await launchCommand(host.store, project) : undefined;
  if (launch) ({ command, reason } = launch);
  const tests = gate.key === 'tests' && !landingCommand ? await planTests(host.store, project, cwd, files, ctx.controller.signal, Boolean(gate.landing_tests), task.base) : undefined;
  if (tests) command = tests.command || undefined;
  const event = { gate: gate.key, ...(tests ? { selected: true } : {}), ...(gate.key === 'tests' ? { test_speedup: true, narrow_tests: Boolean(tests), landing: Boolean(gate.landing_tests) } : {}) };
  if (gate.key === 'build' && command && !landingCommand) {
    const signal = ctx.controller.signal;
    const fingerprint = await nativeFingerprint(project, { name: 'build gate', full: command, native: buildGatePatterns }, task.worktree!, signal);
    if (fingerprint.hash === (await nativeBuilds(host.store, project))['build gate']?.hash) {
      reason = 'Native inputs match the last good build, so no build is needed.';
    } else if (!await nativeChange(project, task, cwd, buildGatePatterns, signal, files)) {
      reason = 'This task changes only JavaScript or other non-native files, so no build is needed.';
    }
    if (reason) command = undefined;
  }
  ctx.controller.signal.throwIfAborted();
  await host.gateSave(ctx, gate.key, { status: 'running', command });
  await host.event(ctx.id, 'gate-started', `Running ${gate.name.toLowerCase()}.`, event);
  let testFields: Partial<Gate> = {};
  let environment = false;
  let baseReused: Gate['base_reused'];
  let detail = ''; let failure = ''; let sorted = ''; let headline: string | undefined; let log: string | undefined; let projectProblem = false; let unrelated = false; let loadRelated: Gate['load_related'];
  let reviewed: ReviewRecord | undefined;
  if (model) {
    await host.store.activity(ctx.id, gate.key === 'review' ? 'Looking for bugs and missed requirements.' : 'Checking permissions, data handling and dependencies.', true);
    const record = await host.runReview(ctx, project, task, cwd, gate.key as 'review' | 'security', gate.rounds);
    if (!record) return;
    reviewed = record;
    await host.gateSave(ctx, gate.key, { commit: record.commit, content_hash: record.content_hash, context_hash: record.context_hash, independence: record.independence });
    const blocking = record.findings.map(f => f.text);
    detail = blocking.length ? `${blocking.length} blocking finding${blocking.length === 1 ? '' : 's'}: ${blocking.join('; ')}` : ['No blocking findings.', ...record.notes].join(' ');
    if (record.independence) detail += ' ' + independenceText(record.independence, record.agent as Agent, record.independence_reason);
    failure = record.classified ? formatFindings(record.classified.blocking) : blocking.join('\n');
  } else if (!command && tests) {
    ({ detail, ...testFields } = testDetails(tests, ''));
  } else if (!command) detail = reason!;
  else if (launch) {
    const runs = await host.store.readRuns(ctx.id);
    const output = `${Math.max(0, ...runs.map(run => run.run))}/gate-launch-${gate.rounds}.log`;
    const result = await runLaunchGate(host, ctx, project, task, cwd, join(dirname(await host.store.taskFile(ctx.id)), 'runs', output), launch);
    detail = result.detail;
    if (result.status === 'failed') {
      failure = result.failure; log = output;
      projectProblem = failure.startsWith("The check itself couldn't run:");
      environment = projectProblem;
    }
    if (result.status === 'skipped') command = undefined;
  }
  else if (gate.key === 'build') {
    const runs = await host.store.readRuns(ctx.id);
    log = `${Math.max(0, ...runs.map(run => run.run))}/gate-build-${task.build_runs?.length ?? 0}.log`;
    const waitForRelease = async () => {
      const blocked = releaseBlocksNewWork(host.store, host.releasing); if (!await blocked()) return;
      ctx.building ??= Date.now();
      try {
        await host.store.activity(ctx.id, 'Waiting for the release to finish', true, 'release');
        while (await blocked()) await sleep(2000, undefined, { signal: ctx.controller.signal });
      } finally { releaseTaskSlotWait(ctx); }
    };
    const path = join(dirname(await host.store.taskFile(ctx.id)), 'runs', log);
    let result;
    do {
      await waitForRelease();
      result = await host.shell(ctx, command, cwd, path, 'task-check', undefined, true);
    } while (result.releaseInterrupted);
    await host.gateSave(ctx, gate.key, { ms: result.ms, built_at: result.exit ? undefined : result.at, commit: result.exit ? undefined : result.commit });
    if (result.exit) {
      await fail();
      ctx.controller.signal.throwIfAborted();
      const startup = serverFailure(result.output);
      if (startup) {
        projectProblem = true;
        environment = true;
        detail = failure = environmentReport((await checkEnvironment(host.store, startup)).message, namedFailures(result.output, [cwd]));
      } else {
        const { errors, diagnoses } = buildProblems(result.output, command);
        const cause = diagnoses.find(d => ['pods', 'podfile-lock', 'pod-pinned', 'pods-not-installed', 'dependencies', 'leftover', 'disk', 'simulator', 'offline', 'locale', 'path'].includes(d.id));
        failure = errors.join('\n') || `Build exited with status ${result.exit}.`;
        projectProblem = Boolean(cause) || cannotRun(result.output);
        const next = cause?.id === 'simulator' ? ' Press Restart the simulator service, then Run check again.' : ' Use the repair shown on this task or press Run check again.';
        detail = projectProblem ? `Foreman's check failed at Build: ${cause?.meaning ?? firstLine(failure)}${next}` : firstLine(failure);
      }
    } else {
      const seconds = Math.round(result.ms! / 1000);
      detail = `Built in ${Math.floor(seconds / 60)}m ${seconds % 60}s.`;
    }
  } else {
    const runs = await host.store.readRuns(ctx.id);
    log = `${Math.max(0, ...runs.map(run => run.run))}/gate-${gate.key}-${gate.rounds}.log`;
    await prepare(ctx);
    ctx.controller.signal.throwIfAborted();
    let tree = gate.key === 'tests' && await cleanTree(cwd, ctx.controller.signal);
    const head = gate.key === 'tests' ? await git(cwd, ['rev-parse', 'HEAD'], ctx.controller.signal) : undefined;
    if (head) startTestsRound(ctx, head);
    const commit = tree && head;
    const runsDir = join(dirname(await host.store.taskFile(ctx.id)), 'runs');
    const saved = gate.tests_result;
    let partial = false;
    let output: Awaited<ReturnType<VerifyHost['runCheck']>>;
    const previous = commit && saved && saved.commit === commit && saved.command === command && /^\d+\/gate-tests-\d+\.log$/.test(saved.log)
      ? await readFile(join(runsDir, saved.retried ? saved.log.replace('.log', '-rerun.log') : saved.log), 'utf8').catch(() => undefined) : undefined;
    if (saved && previous) {
      log = saved.log;
      output = { exit: 1, output: checkLogOutput(previous), busy: saved.busy, detail: 'Resumed from the saved test run.',
        load_related: saved.retried ? { retried: true, passed: false } : undefined };
      await fail();
    } else {
      if (saved) await host.gateSave(ctx, gate.key, { tests_result: undefined });
      const logPath = join(runsDir, log);
      output = await host.runCheck(ctx, command, cwd, logPath, 'task-check', undefined, tests, true, ctx.parallelParent ? fail : undefined, gate.key === 'tests')
        .catch(async error => {
          if (!(error instanceof TestsTimeout) || !error.started) throw error;
          const text = checkLogOutput(await readFile(logPath, 'utf8').catch(() => ''));
          if (!namedFailures(text, [cwd]).length || serverFailure(text)) throw error;
          await fail();
          partial = true;
          return { exit: 1, output: text, busy: false, detail: '' };
        });
      command = tests?.command ?? command;
      if (commit && !partial && output.exit && !output.environment && !cannotRun(output.output)) {
        await host.gateSave(ctx, gate.key, { tests_result: { commit, command, log, busy: output.busy, retried: Boolean(output.load_related?.retried) } });
      }
    }
    ctx.controller.signal.throwIfAborted();
    loadRelated = output.load_related;
    if (output.environment) {
      environment = true;
      const problems = namedFailures(output.output, [cwd, task.worktree!]);
      const baseline = problems.length ? await host.baselineProblems(ctx, project, task, gate, files, log, 'task-check',
        landingFix?.base ?? await taskForkPoint(project, task, ctx.controller.signal), tests, failedTestFiles(tests, output.output, cwd), gate.key === 'tests' ? landingCommand : undefined)
        .catch(error => { if (!(error instanceof TestsTimeout)) throw error; return undefined; }) : undefined;
      projectProblem = true;
      baseReused = baseline?.reused;
      detail = failure = environmentReport(output.environment, problems, baseline);
    } else if (loadRelated?.retried === false) {
      failure = firstLine(output.output) || output.detail;
      detail = failure;
      projectProblem = cannotRun(output.output);
    } else if (output.exit) {
      const roots = [cwd, await realpath(cwd), task.worktree!, await realpath(task.worktree!)];
      if (cannotRun(output.output)) {
        projectProblem = true;
        detail = `The check itself couldn't run: ${firstLine(problemLines(output.output, roots).join('\n'))}.`;
        failure = detail;
      } else {
        const problems = problemLines(output.output, roots);
        const failed = failedTestFiles(tests, output.output, cwd);
        let shortcut = partial ? 'Test time ran out during the suite.' : '';
        const baseline: Awaited<ReturnType<VerifyHost['baselineProblems']>> = shortcut ? { problems: [] } :
          await host.baselineProblems(ctx, project, task, gate, files, log, 'task-check', landingFix?.base ?? await taskForkPoint(project, task, ctx.controller.signal), tests, failed, gate.key === 'tests' ? landingCommand : undefined)
            .catch(error => {
              if (!(error instanceof TestsTimeout)) throw error;
              shortcut = 'Test time ran out during the base comparison.';
              return { problems: [] };
            });
        baseReused = baseline.reused;
        const added = problems.filter(line => !baseline.problems.includes(line));
        const failedTests = added.filter(line => testFailure.test(line)).length;
        if (!shortcut && gate.key === 'tests' && (!output.busy || loadRelated?.retried) && failedTests > confirmationLimit && !picturesOnly(sortFailures(output.output))) {
          shortcut = 'Many tests failed (' + failedTests + ').';
        }
        const outstanding = problems.length ? added : ['Test command exited with status ' + output.exit + '.'];
        unrelated ||= problems.length > added.length;
        if (baseline.unusable) {
          detail = baseline.unusable.startsWith("The check itself couldn't run:")
            ? environmentReport(baseline.unusable, namedFailures(output.output, roots), baseline)
            : unknownBaseline(problems.length, baseline.unusable);
          projectProblem = baseline.unusable.startsWith("The check itself couldn't run:");
          environment = projectProblem;
          failure = projectProblem ? detail : detail + '\n' + problems.join('\n');
          if (!projectProblem) {
            sorted = sortedFix(output.output, failure, []);
            headline = failureHeadline(output.output);
          }
        } else if (added.length || !problems.length || (tests?.node && output.busy) || parallelFiles(tests).length) {
          const rerun: Confirmation = shortcut ? { confirmed: [], flaky: [], unconfirmed: outstanding } : await host.confirmProblems(ctx, command, cwd, join(dirname(await host.store.taskFile(ctx.id)), 'runs', log), output.output, roots, added, baseline.problems, project, 'task-check', loadRelated?.retried ? output : undefined, tests, output.busy, gate.key === 'tests')
            .catch(error => {
              if (!(error instanceof TestsTimeout)) throw error;
              return { confirmed: [], flaky: [], unconfirmed: outstanding };
            });
          projectProblem = Boolean(rerun.cannotRun);
          unrelated ||= rerun.flaky.length > 0;
          const pending = rerun.unconfirmed?.map(line => line + ' (not yet confirmed against the base)') ?? [];
          failure = [...rerun.confirmed, ...pending].join('\n');
          detail = failure ? `${rerun.confirmed.length} new problem${rerun.confirmed.length === 1 ? '' : 's'}: ${firstLine(failure)}` : `No new problems (${problems.length - added.length} were already there before this change).`;
          if (pending.length) {
            detail = (shortcut || 'Test time ran out during confirmation.') + ' ' + pending.length + ' not yet confirmed against the base.';
            failure = detail + '\n' + failure;
          }
          if (rerun.flaky.length) detail += ` ${rerun.flaky.length} flaky, passed on re-run: ${firstLine(rerun.flaky[0])}.`;
          if (rerun.busy) detail += busyTestDetail;
          if (rerun.learned?.length) detail += ' Will run alone: ' + rerun.learned.join(', ') + '.';
          if (rerun.environment) {
            environment = true;
            detail = failure = rerun.environment;
          } else if (projectProblem) detail = "The check itself couldn't run: " + failure;
          if (failure && !projectProblem && baseline.environment) {
            projectProblem = true;
            environment = true;
            headline = baseline.environment;
            detail = `${headline}\n${rerun.confirmed.length} more failed only with this change: ${firstLine(failure)}`;
          }
          if (failure && !projectProblem) {
            const confirmed = rerun.output ?? output.output;
            sorted = sortedFix(confirmed, failure, [...problems.filter(line => baseline.problems.includes(line)), ...rerun.flaky]);
            headline = failureHeadline(confirmed);
            if (!host.buildCommand(command, project) && rerun.output && !baseline.problems.length) {
              const initial = sortFailures(output.output);
              const matches = sortFailures(confirmed);
              if (picturesOnly(matches)) {
                const configured = project.gates?.picture_update;
                const names = matches.snapshots.flatMap(test => test.images ?? [test.title]).join(', ');
                if (!files.some(uiFile)) {
                  await host.stopScreenshots(ctx, gate.key, names + ' differ, but no UI files changed. Check the differences before updating the pictures manually and trying again.', log);
                }
                if (!matches.snapshots.every(f => initial.snapshots.some(i => i.file === f.file && i.line === f.line && i.project === f.project && i.title === f.title))) {
                  await host.stopScreenshots(ctx, gate.key, 'different tests failed on the second run. Check ' + names + ' and try again.', log);
                }
                if (!updateCommands(command, matches, cwd, configured)) {
                  await host.stopScreenshots(ctx, gate.key, names + ' differ. This is expected when you change a screen on purpose. In Project settings under Checks, set Picture update command to the command that regenerates these pictures, then choose Try again.', log);
                }
                const updated = await host.updateScreenshots(ctx, task, gate, cwd, command, log, matches, tests, configured);
                detail = updated.detail;
                output = { ...output, exit: 0, output: updated.output, detail: '', load_related: undefined };
                loadRelated = undefined;
                log = log.replace('.log', '-full.log');
                tree = tests && await cleanTree(cwd, ctx.controller.signal);
                failure = '';
              }
            }
          }
        } else detail = `No new problems (${problems.length} were already there before this change).`;
        if (baseline.environment && !failure) detail += ' ' + baseline.environment;
      }
    } else detail = gate.key === 'types' && project.gates?.types_strict ? 'Type check passed.' : 'No new problems (0 were already there before this change).';
    if (loadRelated?.retried) log = log.replace('.log', '-rerun.log');
    if (output.detail && !detail.startsWith("The check itself couldn't run:")) detail = output.detail + ' ' + detail;
    if (tests) {
      const { detail: summary, ...fields } = testDetails(tests, output.output);
      testFields = projectProblem ? { tests_ran: [], tests_skipped: undefined, tests_reason: tests.reason } : fields;
      if (!projectProblem) detail += ' ' + summary;
      if (tree && fullSuitePassed(output) && tree === await cleanTree(cwd, ctx.controller.signal)) await passedTree(host.store, project, tree, true, task.id);
    }
  }
  let proofLine: string | undefined;
  if (gate.key === 'tests' && !failure && bugFix(task)) {
    const exempt = proofSkip(files);
    const skip = exempt ?? (!project.gates?.tests ? 'No test command is configured.' : undefined);
    let proof = proofOutcome(task, skip);
    if (!skip) try {
      const signal = ctx.controller.signal;
      const base = await taskForkPoint(project, task, signal);
      const run = await proofRun(task, project, files, base, tests, signal);
      if (typeof run === 'string') proof = run === unselectableTests ? proofOutcome(task, run, []) : proofUnavailable(run);
      else if (run) {
        log ??= `${Math.max(0, ...(await host.store.readRuns(ctx.id)).map(run => run.run))}/gate-tests-${gate.rounds}.log`;
        const path = join(dirname(await host.store.taskFile(ctx.id)), 'runs', log.replace('.log', '-proof.log'));
        const replay = await host.runCheck(ctx, run.command, cwd, path, 'task-check', undefined, run, false, undefined, true);
        const names = run.proof.names;
        const failed = proofFailures(replay.output, names);
        if (failed.length) {
          log = log.replace('.log', '-proof.log');
          const problem = 'The regression tests did not pass with the change.\n' + redact(failed.join('\n'));
          proof = { detail: problem, failure: problem };
        } else if (replay.environment || replay.incomplete || replay.exit) {
          const unavailable = !passedCases(replay.output, names, 'any') &&
            (wrapperUnavailable(run.proof, replay) || [126, 127].includes(replay.exit) || cannotRun(replay.output));
          const issue = replay.environment || (unavailable ? 'The test runner could not start.' : '')
            || replay.detail || (replay.busy || replay.incomplete ? 'The replay was interrupted or busy.' : 'No changed test failure could be identified with the change.');
          proof = proofUnavailable(redact(issue));
        } else {
          const proofPassedWithChange = names.filter(name => passedCases(replay.output, [name]));
          const baseRun = { ...run, baseProofMs: Math.max(60_000, 3 * (replay.proofMs ?? 0)), proofPassedWithChange };
          const result = await host.baselineProblems(ctx, project, task, gate, files, log, 'task-check', base, baseRun, run.files, run.command);
          baseReused = result.reused;
          const issue = result.environment || result.unusable;
          proof = issue ? issue === compileSkip ? proofOutcome(task, issue, []) : proofUnavailable(redact(issue))
            : proofOutcome(task, undefined, result.problems);
          if (!issue && !passedCases(replay.output, result.problems)) proof = proofUnavailable(selectionSkip);
          else if (result.unfinished) proof.detail += ' ' + result.unfinished + (result.unfinished === 1 ? ' test' : ' tests') + ' did not finish on the base.';
        }
      }
    } catch (error) {
      ctx.controller.signal.throwIfAborted();
      if (error instanceof Interrupted) throw error;
      proof = proofUnavailable(error instanceof MachineStillBusy ? 'The Mac was too busy to run the proof.' : redact(firstLine(error)) + '.');
    }
    if (proof.detail.startsWith('Proof:')) proofLine = proof.detail;
    const evidence = task.attachments.filter(a => evidenceFile.test(a.name));
    const replay = task.worker?.result?.summary.match(/^Evidence replay:[ \t]*(.+)$/im)?.[1];
    if (!exempt && evidence.length) {
      const files = evidence.map(a => a.name).join(', ');
      const reported = evidence.some(a => replay?.includes(a.name) &&
        /[^\s,;:.-]/.test(replay.slice(replay.indexOf(a.name) + a.name.length)));
      if (reported) proof.detail = 'Agent replay (unverified): ' + replay + '. ' + proof.detail;
      if (!reported || evidence.some(a => !replay?.includes(a.name))) proof.detail += ' Evidence: ' + files + '.';
      if (!reported) proof.detail = 'No evidence replay outcome was reported. ' + proof.detail;
    }
    failure = proof.failure;
    detail = proof.detail + ' ' + detail;
  }
  if (gate.key === 'tests') testFields.tests_result = undefined;
  if (environment) Object.assign(event, { outcome: 'environment' });
  return { gate, model, landingFix, command, event, testFields: { ...testFields, base_reused: baseReused, run_base_again: undefined }, detail, failure, sorted, headline, log, projectProblem, unrelated, loadRelated, reviewed, proofLine };
}
