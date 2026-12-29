import { checkLifetime } from './build-queue.ts';
import { checkEnvironment, environmentReport, namedFailures, serverFailure } from './busy-port.ts';
import { realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import type { ForemanStore, Project, Task, Gate } from '../core/index.ts';
import { changedFilesFrom, git } from './git.ts';
import { checkFiles, landingRequired, requiredGates, fullSuite, gateCommand } from './config.ts';
import { planTests, cleanTree, passedTree, parallelFiles, testDetails, failedTestFiles, nodeFailures } from './related-tests.ts';
import { cannotRun, failureHeadline, fullSuitePassed, problemLines, sortedFix, testFailure, unknownBaseline } from './checks.ts';
import { busyTestDetail } from './test-isolation.ts';
import { firstLine, type Check } from './landing.ts';
import type { Context, CheckOrigin } from './index.ts';
import type { shell, runCheck, baselineProblems, confirmProblems } from './check-runner.ts';

type Bound<F> = F extends (host: any, ...rest: infer R) => infer T ? (...rest: R) => T : never;

interface LandingCheckHost {
  store: ForemanStore;
  task(ctx: Context): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
  gateSave(ctx: Context, key: string, update: Partial<Gate>): Promise<unknown>;
  prepareTaskCopy(ctx: Context, project: Project, task: Task, origin?: CheckOrigin): Promise<void>;
  shell: Bound<typeof shell>;
  runCheck: Bound<typeof runCheck>;
  baselineProblems: Bound<typeof baselineProblems>;
  confirmProblems: Bound<typeof confirmProblems>;
}

export async function landingChecks(host: LandingCheckHost, ctx: Context, project: Project, cwd: string, base: string, origin: CheckOrigin, newFiles?: string[], { candidate, strict, testBase, fetched, sources }: { candidate?: Task; strict?: boolean; testBase?: string; fetched?: string; sources?: string[] } = {}): Promise<Check[]> {
  const results: Check[] = [];
  const commands = new Set<string>();
  const task = candidate ?? await host.task(ctx);
  const { files, error } = await checkFiles(project, task, ctx.controller.signal, async () => {
    if (newFiles === undefined && testBase && fetched && task.landing?.checks_pending) {
      newFiles = (await git(task.worktree!, ['diff', '--name-only', '--no-renames', '-z', testBase, fetched], ctx.controller.signal))
        .split('\0').filter(Boolean).map(file => relative(project.subdir || '.', file));
    }
    return changedFilesFrom(task, task.base!, project.subdir, ctx.controller.signal);
  });
  const runs = await host.store.readRuns(ctx.id);
  const gates = requiredGates(project, strict ? { ...task, lane: undefined } : task, strict ? files : newFiles ?? files, true).filter(g => g.key !== 'review' && g.key !== 'security' && (g.key !== 'build' || Boolean(task.feature_work)));
  for (const gate of gates) {
    using check = checkLifetime();
    await check.run(() => runGate(gate));
    if (strict && results.at(-1)?.exit) break;
  }
  if (error) throw error;
  return results;

  async function runGate(gate: Gate) {
    const full = gate.key === 'tests' && fullSuite(project);
    const required = gate.key.startsWith('check-') && landingRequired(project, task, project.checks[Number(gate.key.slice(6))]);
    if (error && !required) return;
    const recorded = candidate ? undefined : task.gates?.find(g => g.key === gate.key);
    if (full && !task.landing?.checks_pending && recorded?.status === 'overridden') return;
    if (!strict && !full && !required && newFiles && (!newFiles.length || !gateCommand(project, gate, newFiles).command)) return;
    const signal = ctx.controller.signal;
    if (full && !project.gates?.tests_full_at_landing && !task.landing?.checks_pending && await passedTree(host.store, project, await cleanTree(cwd, signal), false, task.id)) {
      const previous = task.gates?.find(gate => gate.key === 'tests');
      const detail = 'Ran 0 of ' + ((previous?.tests_ran?.length ?? 0) + (previous?.tests_skipped ?? 0)) + ' test files at landing. The tests already passed on this exact code.';
      if (recorded) await host.gateSave(ctx, gate.key, { landing_tests: detail });
      await host.event(ctx.id, 'gate-skipped', detail, { gate: gate.key, selected: true });
      return;
    }
    const scoped = origin === 'landing-check' && !strict && task.landing?.checks_pending ? newFiles : undefined;
    const tests = full ? await planTests(host.store, project, cwd, [...new Set([...files, ...(newFiles ?? [])])], signal, true, testBase ?? task.base!) : undefined;
    if (tests?.full && results.some(check => check.gate === 'types' && check.exit)) {
      if (recorded?.status === 'overridden' || recorded?.status === 'failed') await host.gateSave(ctx, gate.key, { status: 'pending', detail: 'The merged code still needs the full test suite.' });
      return;
    }
    let command = tests?.command ?? gateCommand(project, gate, scoped ?? files).command;
    if (!command || strict && commands.has(command.trim())) { if (tests && recorded) await host.gateSave(ctx, gate.key, { landing_tests: testDetails(tests, '').detail }); return; }
    commands.add(command.trim());
    // A task-gate pass alone never satisfies a required full landing suite.
    const revisions = async () => JSON.stringify([task.id, fetched ?? task.base,
      sources ?? await git(cwd, ['rev-parse', 'HEAD'], signal), command]);
    const receipt = tests?.full && await revisions();
    if (receipt && await passedTree(host.store, project, await cleanTree(cwd, signal), false, receipt)) {
      const detail = 'The full landing suite already passed on these commits.';
      if (recorded) await host.gateSave(ctx, gate.key, { landing_tests: detail });
      await host.event(ctx.id, 'gate-skipped', detail, { gate: gate.key, selected: true });
      results.push({ gate: gate.key, command, exit: 0, output: detail });
      return;
    }
    const log = `${Math.max(0, ...runs.map(run => run.run))}/landing-${gate.key}.log`;
    if (recorded && !tests) await host.gateSave(ctx, gate.key, { status: 'running', command, detail: '' });
    const event = { gate: gate.key, ...(tests ? { selected: true } : {}), ...(gate.key === 'tests' ? { test_speedup: true, narrow_tests: Boolean(tests), landing: true } : {}) };
    await host.event(ctx.id, 'gate-started', `Running ${tests?.full ? 'the full test suite' : gate.name.toLowerCase()} at landing.`, event);
    await host.prepareTaskCopy(ctx, project, task, origin);
    const tree = tests && await cleanTree(cwd, signal);
    const logPath = join(dirname(await host.store.taskFile(ctx.id)), 'runs', log);
    const result = gate.key === 'build'
      ? { ...await host.shell(ctx, command, cwd, logPath, origin, undefined, true), detail: '', environment: undefined, load_related: undefined }
      : await host.runCheck(ctx, command, cwd, logPath, origin, undefined, tests, !task.feature_work, undefined, gate.key === 'tests', gate.key === 'types');
    command = tests?.command ?? command;
    let incomplete = result.incomplete || result.exit === 124 || (result.exit > 128 && result.exit <= 192)
      || result.load_related?.retried === false || /^\s*No tests found/m.test(result.output);
    // Regular landings compare failures with the newer base. Feature checks use an empty baseline.
    let sorted: string | undefined, failureOutput: string | undefined, headline: string | undefined;
    let exit = result.exit, output = result.output, known = 0, flaky = 0, knownTests = '', retryNote = '', stopped: string | undefined;
    const startup = exit && serverFailure(output);
    const environment = result.environment ?? (startup ? (await checkEnvironment(host.store, startup)).message : undefined);
    if (environment) {
      const problems = namedFailures(output, [cwd, task.worktree!]);
      const before = problems.length && !task.feature_work
        ? await host.baselineProblems(ctx, project, task, gate, files, log, origin, testBase ?? task.base!, tests, failedTestFiles(tests, output, cwd))
        : undefined;
      output = environmentReport(environment, problems, before || undefined);
      headline = stopped = environment;
    } else if (exit && (tests?.node || !task.feature_work && result.load_related?.retried !== false) && !cannotRun(output)) {
      const roots = [cwd, await realpath(cwd), task.worktree!, await realpath(task.worktree!)];
      const problems = problemLines(output, roots);
      let newBase = task.base!;
      // The batch fetch pins its base without updating the shared FETCH_HEAD.
      if (!candidate) {
        try { newBase = await git(task.worktree!, ['rev-parse', 'FETCH_HEAD'], ctx.controller.signal); } catch {}
      }
      const before = task.feature_work ? { problems: [], unusable: undefined, environment: undefined }
        : await host.baselineProblems(ctx, project, task, gate, files, log, origin, newBase, tests, failedTestFiles(tests, output, cwd));
      const baseline = before.unusable ? [] : before.problems;
      const added = problems.filter(line => !baseline.includes(line));
      known = problems.length - added.length;
      const confirm = before.unusable ? !before.unusable.startsWith("The check itself couldn't run:") && tests?.node : added.length || !problems.length || (tests?.node && result.busy) || parallelFiles(tests).length;
      if (confirm) {
        const rerun = await host.confirmProblems(ctx, command, cwd, logPath, output, roots, added, baseline, project, origin, !tests?.node && result.load_related?.retried ? result : undefined, tests, result.busy, gate.key === 'tests', gate.key === 'types');
        if (rerun.unconfirmed) incomplete = true;
        output = rerun.confirmed.join('\n'); flaky = rerun.flaky.length;
        if (tests?.node && flaky) {
          const failures = nodeFailures(tests, result.output, cwd);
          const names = [...new Set(rerun.flaky.flatMap(file => {
            const named = failures.filter(failure => failure.file === file && failure.test !== file && !failure.test.endsWith('/' + file));
            return named.length ? named.map(failure => failure.test) : [file];
          }))];
          await host.store.recordLoadFlaky(project.id, names, task.id);
          await host.event(ctx.id, 'tests-passed-alone', `${names.length} tests failed under load and passed alone: ${names.join(', ')}`, { tests: names });
        }
        if (rerun.busy) retryNote += busyTestDetail;
        if (rerun.learned?.length) retryNote += ' Will run alone: ' + rerun.learned.join(', ') + '.';
        if (rerun.cannotRun) output = rerun.environment ?? ("The check itself couldn't run: " + output);
        if (rerun.environment) headline = stopped = firstLine(rerun.environment);
        if (!rerun.confirmed.length && !rerun.cannotRun) exit = 0;
        else if (before.environment && !rerun.cannotRun) {
          headline = before.environment;
          output = `${headline}\n${rerun.confirmed.length} more failed only with this change: ${output}`;
        } else if (!before.unusable && !rerun.cannotRun) {
          failureOutput = rerun.output ?? result.output;
          sorted = sortedFix(failureOutput, output, problems.filter(line => baseline.includes(line)), true);
        }
      } else if (!before.unusable && problems.length) {
        exit = 0; known = problems.length;
        if (!before.environment && problems.every(line => testFailure.test(line))) knownTests = `${known} ${known === 1 ? 'test already fails' : 'tests already fail'} on ${base} (${problems.map(line => line.replace(/^(?:FAIL |--- FAIL: |FAILED )/, '').replace(/ FAILED$/, '')).join(', ')}); nothing new failed.`;
      }
      if (!exit && before.environment) retryNote += ' ' + before.environment;
      if (exit && before.unusable) {
        if (before.unusable.startsWith("The check itself couldn't run:")) {
          output = environmentReport(before.unusable, namedFailures(result.output, roots), before);
          headline = stopped = firstLine(before.unusable);
        } else {
          failureOutput = result.output;
          output = unknownBaseline(problems.length, before.unusable) + '\n' + problems.join('\n');
          sorted = sortedFix(result.output, output, [], true);
        }
      }
    } else if (exit) {
      const unavailable = cannotRun(output);
      if (!unavailable) failureOutput = output;
      output = problemLines(output, [cwd, task.worktree!]).join('\n') || `Command exited with status ${exit}.`;
      if (unavailable) output = "The check itself couldn't run: " + output;
    }
    // Only the landing receipt can use the final verdict after retries and baseline comparison.
    if (tree && !incomplete && !stopped && !exit && tree === await cleanTree(cwd, signal)) {
      if (fullSuitePassed(result)) await passedTree(host.store, project, tree, true, task.id);
      if (receipt && tests?.full && fullSuitePassed({ exit, output }) && receipt === await revisions())
        await passedTree(host.store, project, tree, true, receipt);
    }
    results.push({ gate: gate.key, sorted, headline: headline ?? (failureOutput ? failureHeadline(failureOutput) : undefined), command, ...result, exit, output, environment: stopped });
    const status = exit ? 'failed' : 'passed';
    const outcome = exit ? headline ? output : firstLine(output) : gate.key === 'types' && project.gates?.types_strict ? 'Type check passed.' : knownTests || `No new problems (${known} were already there before this change).`;
    const detail = (tests ? testDetails(tests, result.output).detail + ' ' : '') + (result.detail && result.detail + ' ') + outcome + (flaky ? ` ${flaky} flaky, passed on re-run.` : '') + retryNote;
    if (tests && recorded) await host.gateSave(ctx, gate.key, { landing_tests: detail });
    if (recorded && (!tests || exit || recorded.status === 'failed' || recorded.status === 'pending')) await host.gateSave(ctx, gate.key, { status, detail, command, log: result.load_related?.retried ? log.replace('.log', '-rerun.log') : log, load_related: result.load_related });
    await host.event(ctx.id, exit ? 'check-failed' : 'check-passed', `${gate.name} ${status}: ${detail}`, { ...event, status, ...(stopped && { outcome: 'environment' }) });
  }
}
