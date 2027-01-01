import { compileSkip, passedCases, proofFailures, selectionSkip, wrapperUnavailable } from './fix-proof.ts';
import { randomUUID } from 'node:crypto';
import { clearEnvironmentRetry, Environment, repeated } from './environment.ts';
import { syncBuildCopy, verifyBuildTree, buildSpeed, saveBuild, buildGatePatterns, nativeFingerprint } from './build-copy.ts';
import { cacheRetryTracker, simulatorCommand, xcodeCacheRun } from './xcode-cache.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { TestsTimeout, testsLimit, releaseTaskSlotWait, timeProcess } from './task-budget.ts';
import { guardReferences, ReferenceError } from './references.ts';
import { oncePerRun, refreshReferenceLinks, shareFiles, sharedEntries } from '../core/shared.ts';
import { baseCheckKey, readBaseCheck, saveBaseCheck, type BaseCheckLog } from '../core/base-check-cache.ts';
import { prepareCopy, buildDirectory, inspectPreparation, keyFor } from './preparation.ts';
import { MachineStillBusy, observeCheck, retryBusyCheck } from './machine.ts';
import { acquireBuildSlot, type BuildRelease } from './build-queue.ts';
import { findBuilds, stopCommand } from './command.ts';
import { rm, open, stat, lstat, readFile, readdir, symlink, realpath, mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ForemanStore, Project, Task, Gate } from '../core/index.ts';
import { subscriptionEnvironment, processIdentity } from './runner.ts';
import { rerunEnvironment, confirmNodeFailures, failedRetry, refreshQueuedTests, busyTestDetail, type Confirmation } from './test-isolation.ts';
import { stageCommand, checkJob } from './stage-command.ts';
import { BlockedLoginRead, checkSandbox } from './check-sandbox.ts';
import { baselineCommand, failedTestFiles, testSlot, serialTestOutput, type TestRun } from './related-tests.ts';
import { baseEnvironment, cannotRun, checkLogOutput, confirmRepeatedProblems, problemLines, retryLegacyCheck, sandboxOptOutWarning } from './checks.ts';
import { commandDir, gateCommand, gateScope } from './config.ts';
import { firstLine, Interrupted, landingCheckWait } from './landing.ts';
import { git, workdir } from './git.ts';
import type { Context, CheckOrigin } from './index.ts';
import { launchOutput } from './launch-gate.ts';
import { checkEnvironment, namedFailures, playwrightTimeout, serverFailure } from './busy-port.ts';
import { inFolder } from './process-cleanup.ts';

interface CheckHost {
  store: ForemanStore;
  task(ctx: Context): Promise<Task>;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  event(id: string, type: string, text: string, data?: Record<string, unknown>): Promise<void>;
  closed(): boolean;
}

export const buildCommand = (command: string, project?: Project) => (Boolean(command) && project?.build_gate?.command.trim() === command) || project?.try?.some(target => target.full === command) || /\b(?:xcodebuild|gradlew?|pod)\b|\b(?:expo|react-native)\s+(?:run:|run-)|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build[\w:-]*|ios|android|sim[-\w]*)\b|\bjust\s+(?:sim[-\w]*|ios|android|build[-\w]*)/.test(command);

export const shareWithAndroidLaunch = (path: string) =>
  basename(path) === 'debug.keystore' || !/\.(?:keystore|jks|jceks|p12|pfx|pem|key)$/i.test(path);

export async function shell(host: CheckHost, ctx: Context, command: string, cwd: string, log: string, origin: CheckOrigin, clearBy?: number, gateBuild = false, tests?: TestRun, isolate = false, testsGate = false, afterBuild?: (cwd: string, tree: string) => Promise<void>, androidLaunch?: AbortSignal, retryNote?: string, typesGate = false) {
  let resumeAfterRelease: string | undefined;
  for (;;) {
    const result = await shellAttempt(host, ctx, command, cwd, log, origin, clearBy, gateBuild, tests, isolate, testsGate, afterBuild, androidLaunch, retryNote, resumeAfterRelease, typesGate);
    if (!result.releaseInterrupted || !result.releaseToken) return result;
    resumeAfterRelease = result.releaseToken;
    command = result.command;
    await host.store.activity(ctx.id, 'Paused for a release', true, 'machine');
  }
}

async function shellAttempt(host: CheckHost, ctx: Context, command: string, cwd: string, log: string, origin: CheckOrigin, clearBy?: number, gateBuild = false, tests?: TestRun, isolate = false, testsGate = false, afterBuild?: (cwd: string, tree: string) => Promise<void>, androidLaunch?: AbortSignal, retryNote?: string, resumeAfterRelease?: string, typesGate = false) {
  let charged = 0;
  const parent = ctx.parallelParent ?? ctx;
  const field = testsGate && origin === 'task-check' ? 'testsSpent' : 'spent';
  let result: { exit: number; output: string; busy: boolean; at?: string; ms?: number; commit?: string; setupFailure?: string; incomplete?: boolean; environment?: string } | undefined;
  const task = await host.task(ctx), project = await host.store.getProject(task.project);
  const proof = tests?.proof;
  const budgetedTests = testsGate && origin === 'task-check' && !proof;
  const deadline = budgetedTests ? new AbortController() : undefined;
  if (deadline && parent.testsSpent >= testsLimit(task)) throw new TestsTimeout(command);
  const node = tests?.node, native = gateBuild || !node && buildCommand(command, project);
  const typecheck = typesGate || command === project.gates?.types;
  const landingTests = origin !== 'task-check' && Boolean(testsGate || tests?.full || isolate && node);
  const testSlotInfo = !isolate && !native ? testSlot(tests, command, project) : undefined;
  const refreshTests = !isolate && !native ? refreshQueuedTests(tests, command, project) : undefined;
  const taskRoot = native && task.worktree ? await realpath(task.worktree) : undefined;
  const taskRelative = taskRoot ? relative(taskRoot, await realpath(cwd)) : undefined;
  const useBuildCopy = taskRelative !== undefined && taskRelative !== '..' && !taskRelative.startsWith('..' + sep) && !isAbsolute(taskRelative);
  // Playwright can write a missing baseline while reporting a failure. An ordinary retry must see the same inputs.
  const watchMissing = !native && /\b(?:playwright test|(?:npm|pnpm|yarn) run)\b/.test(command) && !command.includes('--update-snapshots');
  const untrackedSnapshots = async () => (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ':(glob)**/*-snapshots/**/*'], ctx.controller.signal)).split('\0').filter(Boolean);
  let copyRoot: string | undefined, processPid: number | undefined, commit: string | undefined, buildTree: string | undefined;
  let release: BuildRelease | undefined;
  let cacheRelease: (() => void) | undefined, tracker: ReturnType<typeof cacheRetryTracker> | undefined;
  let clean = false, buildStarted = 0, attemptStarted = 0, commandEnded = 0;
  let retryForRelease = false;
  let fingerprint: Awaited<ReturnType<typeof nativeFingerprint>> | undefined;
  const releaseAbort = new AbortController();
  const proofLimit = proof && tests?.baseProofMs === undefined ? testsLimit(task) : undefined;
  let proofTimeout = proofLimit !== undefined && !resumeAfterRelease ? AbortSignal.timeout(proofLimit) : undefined;
  let baseTimeout: AbortSignal | undefined;
  let proofStarted: number | undefined;
  const checkSignal = AbortSignal.any([ctx.controller.signal, releaseAbort.signal]);
  let signal = proofTimeout ? AbortSignal.any([checkSignal, proofTimeout])
    : deadline ? AbortSignal.any([checkSignal, deadline.signal]) : androidLaunch ?? checkSignal;
  const buildDir = await buildDirectory(host.store, project);
  if (log) await mkdir(dirname(log), { recursive: true });
  const beforeSnapshots = watchMissing ? new Set(await untrackedSnapshots()) : undefined;
  const offset = retryNote && log ? (await stat(log)).size + Buffer.byteLength(retryNote) + 2 : 0;
  const file = log ? await open(log, retryNote ? 'a' : 'w') : undefined;
  let writes = Promise.resolve();
  const output = (chunk: string) => { if (file) writes = writes.then(async () => { await file.write(chunk); }); };
  if (retryNote) output('\n' + retryNote + '\n');
  try {
    ctx.building ??= Date.now();
    release = await acquireBuildSlot(ctx.id, proofTimeout || androidLaunch ? signal : checkSignal, undefined, {
      shadow: { store: host.store, project: project.id, kind: native ? 'build' : typecheck ? 'typecheck' : 'test', rank: origin === 'task-check' ? 2 : 1 }, kind: origin, checkScope: host.store.root, recovery: ctx.epoch, preserveOnAbort: () => host.closed() || retryForRelease, label: (native ? 'a build for ' : 'a check for ') + ctx.id,
      pauseForRelease: origin === 'task-check' && !native && !afterBuild && !androidLaunch ? token => {
        if (!commandEnded && !signal.aborted) releaseAbort.abort(token);
      } : undefined,
      resumeAfterRelease,
      project: native ? undefined : project.id,
      landingTests, testsGate, launchCheck: Boolean(afterBuild),
      heavy: native ? 'the device build for ' + ctx.id : tests?.full && !isolate && command === tests.command ? 'the full test suite for ' + ctx.id : undefined,
      tests: testSlotInfo, refreshTests, resource: native || (project.checks_one_at_a_time && !typecheck) ? buildDir : undefined,
      onWait: (reason, holder, kind) => host.store.activity(ctx.id, (kind === 'queue' && !holder ? landingCheckWait(origin, task.landing?.checks_pending) : undefined) ?? reason, true, kind),
    });
    if (proofLimit !== undefined && resumeAfterRelease) {
      proofTimeout = AbortSignal.timeout(proofLimit);
      signal = AbortSignal.any([checkSignal, proofTimeout]);
    }
    if (refreshTests) command = tests!.command;
    releaseTaskSlotWait(ctx);
    if (gateBuild) {
      signal.throwIfAborted();
      attemptStarted = Date.now();
      if (!useBuildCopy) throw new Error("Foreman needs a task copy before it can run the Build gate.");
    }
    await host.store.activity(ctx.id, 'Running ' + (native ? 'the build.' : 'the check.'), true);
    let script = command;
    if (native) {
      const markers = (await host.store.listTasks()).filter(other => other.project === project.id && other.id !== task.id).map(other => other.trying ?? {});
      const leftovers = await findBuilds(buildDir, markers);
      for (const leftover of leftovers.filter(build => build.owned)) await stopCommand(leftover.pid);
      if (leftovers.some(build => !build.owned)) throw new Error(`A leftover build is holding this project's build folder: ${leftovers.filter(build => !build.owned).map(build => `${build.pid}: ${build.command}`).join('\n')}`);
      if (useBuildCopy) {
        clean = (await buildSpeed(host.store, project)).next.clean;
        const buildProject = androidLaunch && project.share?.length ? { ...project, share: (await sharedEntries(project)).flatMap(entry => entry.files)
          .filter(shareWithAndroidLaunch) } : project;
        const snapshot = await syncBuildCopy(host.store, buildProject, task, signal), { copy } = snapshot;
        buildTree = snapshot.tree;
        await prepareCopy(host.store, project, copy, { slotHeld: true, slot: release, signal, taskId: gateBuild ? undefined : ctx.id, log: async text => { output(text + '\n'); } });
        await verifyBuildTree(copy, snapshot, signal);
        if (gateBuild) {
          const tree = await git(copy, ['rev-parse', 'HEAD^{tree}'], signal);
          commit = snapshot.commit + (tree === snapshot.tree ? '' : '-dirty');
          fingerprint = await nativeFingerprint(project, { name: 'build gate', full: command, native: buildGatePatterns }, copy, signal);
        }
        copyRoot = await realpath(copy);
        cwd = join(copyRoot, taskRelative!);
      }
      script = command.includes('-derivedDataPath') ? command : command.replace(/(^|[;&|]\s*)(\s*(?:xcrun\s+)?(?:[^\s;&|]*\/)?xcodebuild)\b/, '$1$2 -derivedDataPath "$FOREMAN_BUILD_DIR"');
    }
    if (!copyRoot) await refreshReferenceLinks(project, cwd, host.store);
    const env = subscriptionEnvironment();
    if (afterBuild) {
      if (!useBuildCopy) throw new Error('Foreman needs a build copy before it can check the release app.');
      if (!androidLaunch) {
        await launchOutput(command, cwd, host.store, project);
        delete env.XCODE_XCCONFIG_FILE;
      }
    }
    // Release launch checks use this runner but are outside configured check protection.
    const sandbox = afterBuild ? undefined : await checkSandbox(host.store.root, Number(process.env.FOREMAN_PORT ?? 4317), project.gates?.sandbox);
    const simulatorCache = native && useBuildCopy && project.xcode_cache !== false && await simulatorCommand(command, project, cwd);
    const cache = !simulatorCache ? { command: script, env }
      : sandbox && inFolder(sandbox.root, host.store.cacheRoot)
        ? { command: script, env, reason: 'Skipped the Xcode compilation cache because it is inside the protected data folder.' }
        : await xcodeCacheRun(host.store, project, script, env, true, cwd);
    cacheRelease = cache.release;
    if (cacheRelease) tracker = cacheRetryTracker(host.store, project.id, text => host.event(ctx.id, 'xcode-cache', text));
    if (cache.reason) await host.event(ctx.id, 'xcode-cache', cache.reason);
    if (copyRoot) buildStarted = Date.now();
    const testOutput = serialTestOutput(release, output, Boolean(!isolate && !native && (testSlot(tests, command, project)?.cores ?? 0) > 1));
    const taskCopy = task.worktree && await realpath(task.worktree).catch(() => undefined);
    const copy = copyRoot ?? (taskCopy && inFolder(taskCopy, cwd) ? taskCopy : await git(cwd, ['rev-parse', '--show-toplevel'], signal)
      .then(path => path.trim(), () => cwd));
    if (proof) proofStarted = Date.now();
    if (tests?.baseProofMs !== undefined) baseTimeout = AbortSignal.timeout(tests.baseProofMs);
    if (!afterBuild && process.platform === 'darwin' && project.gates?.sandbox === false) output(sandboxOptOutWarning);
    result = await observeCheck(() => guardReferences(project, () => stageCommand(host.store, ctx.id, cache.command, {
      cleanup: { store: host.store, root: copy, log: line => host.event(ctx.id, 'process-cleanup', line) },
      sandbox, cwd, signal: baseTimeout ? AbortSignal.any([signal, baseTimeout]) : signal,
      slot: release, job: checkJob(host.store, project.id, command, { native, typecheck, landing: origin !== 'task-check', parallelFiles: isolate ? 1 : testSlotInfo?.cores }),
      stdout: chunk => { tracker?.feed(chunk); testOutput.write(chunk); }, stderr: output, onRunning: () => {
        if (proof || androidLaunch) return () => {};
        const stop = timeProcess(ctx, task, () => releaseAbort.signal.aborted || !budgetedTests && host.closed() && ctx.controller.signal.aborted, budgetedTests, deadline, command)();
        return () => {
          const before = parent[field];
          stop();
          charged += parent[field] - before;
        };
      },
      onExit: at => { commandEnded = at; },
      env: { ...cache.env, FOREMAN_BUILD_DIR: buildDir, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false', CI: '1' },
      onSpawn: async pid => {
        processPid = pid;
        const process = { pid, identity: await processIdentity(pid) };
        await host.save(ctx, task => {
          if (ctx.parallelParent) (task.worker!.verify_processes ??= []).push(process);
          else task.worker!.process = process;
          return task;
        });
      },
    }, origin, tests?.command === command && !isolate ? tests : undefined)), Boolean(node));
    await testOutput.settled();
    signal.throwIfAborted();
    if (result.exit === 0 && afterBuild) await afterBuild(cwd, buildTree!);
    buildStarted = tracker?.retriedAt ?? buildStarted;
    if (!gateBuild && !afterBuild && buildStarted && result.exit === 0) await saveBuild(host.store, project, 'configured check', Math.max(0, (commandEnded || Date.now()) - buildStarted), clean);
  } catch (error) {
    if (ctx.controller.signal.aborted) throw ctx.controller.signal.reason;
    if (error instanceof ReferenceError) { output(error.message + '\n'); throw error; }
    if (releaseAbort.signal.aborted) {
      retryForRelease = true;
      result = { ...result, exit: 1, output: result?.output ?? '', busy: false };
    } else {
      if (proof && error instanceof Interrupted) throw error;
      if (proofTimeout?.aborted) throw new Error('The proof command timed out.');
      deadline?.signal.throwIfAborted();
      if (error instanceof Environment) {
        if (repeated(task, error)) throw new Error(error.issue.message);
        parent[field] -= charged;
        throw error;
      }
      if (error instanceof MachineStillBusy) throw error;
      const outputText = error instanceof Error ? error.message : String(error); output(outputText + '\n');
      result = { exit: 1, output: outputText, busy: false, incomplete: true, ...(afterBuild ? { setupFailure: outputText } : {}),
        ...(error instanceof BlockedLoginRead ? { environment: "The check itself couldn't run: " + outputText } : {}) };
    }
  } finally {
    try {
      buildStarted = tracker?.retriedAt ?? buildStarted;
      if (gateBuild && attemptStarted && result && !signal.aborted) {
        const at = new Date().toISOString(), ms = Math.max(0, (commandEnded || Date.now()) - (buildStarted || attemptStarted)), ok = result.exit === 0;
        await host.save(ctx, current => ({ ...current, build_runs: [...(current.build_runs ?? []), { at, ms, ok }] }));
        if (ok) await saveBuild(host.store, project, 'build gate', ms, clean, fingerprint);
        Object.assign(result, { at, ms, commit });
      }
    } finally {
      try {
        await tracker?.finish(result?.exit ?? 1);
        cacheRelease?.();
        await release?.();
      }
      finally {
        releaseTaskSlotWait(ctx);
        await writes.finally(() => file?.close());
        await host.save(ctx, task => {
          if (ctx.parallelParent) task.worker!.verify_processes = task.worker!.verify_processes?.filter(process => process.pid !== processPid);
          else delete task.worker!.process;
          if (result && !releaseAbort.signal.aborted) clearEnvironmentRetry(task);
          return task;
        }).catch(() => {});
      }
    }
  }
  await host.task(ctx);
  const text = log ? checkLogOutput((await readFile(log)).subarray(offset).toString('utf8')) : result!.output;
  if (result!.exit && isolate && node && release?.ownerTryOverlap) {
    await host.event(ctx.id, 'tests-alone-try-overlap', 'A device build from Try it was running during a failed test re-run.');
    // A failed re-run with competing work cannot be dismissed as a baseline match.
    result!.busy = true;
  }
  if (beforeSnapshots && result!.exit && text.includes("A snapshot doesn't exist at ")) {
    const missing = new Set([...stripVTControlCharacters(text).matchAll(/^[ \t]*Error: A snapshot doesn't exist at (.+?)(?:, writing actual\.|\.)[ \t]*\r?$/gm)].map(m => resolve(cwd, commandDir(command) ?? '.', m[1])));
    for (const file of await untrackedSnapshots()) {
      const path = resolve(cwd, file);
      if (!beforeSnapshots.has(file) && missing.has(path) && await realpath(path) === path) await rm(path);
    }
  }
  if (retryForRelease) return {
    exit: 1, output: '', busy: false, releaseInterrupted: true as const, releaseToken: releaseAbort.signal.reason as string, command,
  };
  // Callers normalize diagnostics against the task roots; keep subdirectory paths intact.
  return {
    ...result!, releaseInterrupted: false as const, output: result!.environment ? result!.output : copyRoot ? text.replaceAll(copyRoot + '/', taskRoot + '/') : text,
    proofMs: proofStarted === undefined ? undefined : Math.max(0, commandEnded - proofStarted), baseProofTimedOut: baseTimeout?.aborted,
  };
}

type CheckResult = Awaited<ReturnType<typeof retryBusyCheck>> & {
  detail: string;
  environment?: string;
  proofMs?: number;
  baseProofTimedOut?: boolean;
};

export async function runCheck(host: CheckHost, ctx: Context, command: string, cwd: string, log: string, origin: CheckOrigin, subject = 'The check', tests?: TestRun, confirmFiles = true, onFailure?: () => Promise<void>, testsGate = false, typesGate = false): Promise<CheckResult> {
  try {
    let portRetried = false;
    const taskTests = testsGate && confirmFiles && origin === 'task-check';
    let firstFailure: Awaited<ReturnType<typeof shell>> | undefined;
    const result = await retryBusyCheck(async (retry, clearBy) => {
      const script = retry && tests?.refreshIsolation ? tests.command : command;
      const path = retry ? log.replace(/\.log$/, '-rerun.log') : log;
      const selection = retry && tests ? { ...tests, refreshIsolation: undefined } : tests;
      const run = (note?: string) => shell(host, ctx, script, cwd, path, origin, clearBy, false, selection, false, testsGate, undefined, undefined, note, typesGate);
      const output = await run().catch(async error => {
        if (tests?.proof || portRetried || !(error instanceof Environment) || !error.issue.port) throw error;
        const { stopped } = await checkEnvironment(host.store, { busy: true, port: error.issue.port }, { retry: true, task: ctx.id });
        if (!stopped.length) throw error;
        portRetried = true;
        const note = 'Retrying the check once after stopping a leftover server.';
        await host.event(ctx.id, 'process-cleanup', stopped.join('\n') + '\n' + note);
        return run(note);
      });
      if (taskTests && !retry && output.exit) firstFailure = output;
      if (output.exit && onFailure) { await onFailure(); ctx.controller.signal.throwIfAborted(); }
      return output;
    },
      ctx.controller.signal, async reason => { ctx.building ??= Date.now(); await host.store.activity(ctx.id, reason, true, 'machine'); }, output => !tests?.proof && !portRetried && !serverFailure(output)
        && (!tests || Boolean(tests.node && (!confirmFiles || !failedTestFiles(tests, output, cwd).length))), async () => true)
      .catch(error => {
        if (error instanceof TestsTimeout && firstFailure) return { ...firstFailure, load_related: undefined };
        throw error;
      });
    if ('environment' in result && result.environment) return { ...result, detail: '' };
    const startup = result.exit && serverFailure(result.output);
    if (startup) return { ...result, detail: '', environment: tests?.proof
      ? startup.busy ? 'A port needed by the tests is already in use.' : 'The web server needed by the tests could not start.'
      : (await checkEnvironment(host.store, startup)).message };
    if (result.load_related) {
      const retry = result.load_related;
      if (!retry.retried && origin === 'task-check') throw new MachineStillBusy();
      const text = retry.retried ? subject + ' failed while the Mac was busy. It ' + (retry.passed ? 'passed' : 'failed again') + ' on one retry.' : subject + ' failed and the Mac was still busy after 10 minutes. Foreman skipped the retry.';
      await host.event(ctx.id, 'load-related-check', text, { load_related: retry });
      return { ...result, detail: text + (tests?.node && retry.retried && retry.passed ? busyTestDetail : '') };
    }
    return { ...result, detail: '', ...(portRetried ? { incomplete: true } : {}) };
  } finally { releaseTaskSlotWait(ctx); }
}

export async function confirmProblems(host: CheckHost, ctx: Context, command: string, cwd: string, log: string, output: string, roots: string[], added: string[], baseline: string[], project: Project, origin: CheckOrigin, retried?: { exit: number; output: string }, tests?: TestRun, busy = false, testsGate = false, typesGate = false): Promise<Confirmation> {
  if (tests?.node && !retried) {
    const result = await confirmNodeFailures(host.store, project.id, ctx.id, tests, output, cwd, roots, added, baseline, busy,
      (retry, index) => shell(host, ctx, retry, cwd, log.replace('.log', '-rerun-' + index + '.log'), origin, undefined, false, tests, true, testsGate));
    if (result.learned?.length) await host.event(ctx.id, 'tests-alone', 'Passed alone after failing in parallel on two calm runs: ' + result.learned.join(', '), { files: result.learned });
    return result;
  }
  if (retried) return failedRetry(retried, tests?.node && busy ? problemLines(retried.output, roots) : added);
  if (buildCommand(command, project)) return { confirmed: added.length ? added : problemLines(output, roots), flaky: [] };
  const rerunCommand = tests ? baselineCommand(tests, failedTestFiles(tests, output, cwd), project.gates!.tests!) : retryLegacyCheck(command, output);
  if (!rerunCommand) return { confirmed: added.length ? added : [firstLine(output) || 'The test command failed without identifying a test file.'], flaky: [] };
  const rerun = await shell(host, ctx, rerunCommand, cwd, log.replace('.log', '-rerun.log'), origin, undefined, false, tests, false, testsGate, undefined, undefined, undefined, typesGate);
  const environment = await rerunEnvironment(host.store, rerun, roots, baseline);
  if (environment) return environment;
  if (rerun.exit && cannotRun(rerun.output)) return { confirmed: [firstLine(rerun.output)], flaky: [], cannotRun: true };
  const problems = rerun.exit ? problemLines(rerun.output, roots) : [];
  const { confirmed, flaky } = confirmRepeatedProblems(problemLines(output, roots), added, problems, baseline);
  if (rerun.exit && !problems.length) confirmed.push('Command exited with status ' + rerun.exit + '.');
  const discarded = problems.some(line => !baseline.includes(line) && !confirmed.includes(line));
  return { output: discarded ? confirmed.join('\n') : rerun.output, confirmed, flaky };
}

export async function baselineProblems(host: CheckHost, ctx: Context, project: Project, task: Task, gate: Gate, files: string[], log: string, origin: CheckOrigin, at: string, tests?: TestRun, failed?: string[], exactCommand?: string):
  Promise<{ problems: string[]; unfinished?: number; unusable?: string; environment?: string; reused?: BaseCheckLog }> {
  if (gate.key === 'types' && project.gates?.types_strict) return { problems: [] };
  if (tests && !failed?.length) return { problems: [] };
  const configured = exactCommand ?? tests?.command ?? gateCommand(project, gate, files).command ?? '';
  if (!tests?.proof && !tests?.node && buildCommand(configured, project)) return { problems: [] };
  const path = await temporaryCopy(host.store, project, 'baseline');
  try {
    await git(project.repo, ['worktree', 'add', '--detach', path, at], ctx.controller.signal);
    const baseCwd = await workdir(path, project.subdir);
    const proof = tests?.proof;
    if (proof) await git(path, ['restore', '--worktree', '--source=' + proof.head, '--', ...proof.paths.map(file => ':(literal)' + file)], ctx.controller.signal);
    await shareFiles(project, path, oncePerRun(ctx.parallelParent ?? ctx, text => host.event(ctx.id, 'share', text)), false, host.store);
    const taskCwd = await workdir(task.worktree!, project.subdir);
    const taskRoot = await realpath(task.worktree!);
    // Reuse setup's installed state, including workspace-root dependencies in monorepos.
    const scope = gateScope(project.gates?.[gate.key as 'types' | 'lint' | 'tests' | 'tests_full'] ?? '');
    const dir = scope?.dir ?? commandDir(configured);
    if (dir && !await stat(resolve(baseCwd, dir)).catch(() => undefined)) return { problems: [], unusable: 'The original revision has no ' + dir + ' directory.' };
    if (dir) await workdir(baseCwd, dir);
    const preparation = await inspectPreparation(project, taskRoot);
    const baseFiles: string[] = [];
    for (const file of tests ? failed! : files) { try { await stat(join(baseCwd, file)); baseFiles.push(file); } catch {} }
    const command = exactCommand ?? (tests ? baselineCommand(tests, baseFiles, project.gates!.tests!) : gateCommand(project, gate, baseFiles).command);
    if (!command) return { problems: [] }; // Missing new files are not evidence of an existing failure.
    const key = origin === 'task-check' ? await (async () => {
      const preparationKey = await keyFor(project, taskCwd, preparation);
      const commit = await git(path, ['rev-parse', 'HEAD'], ctx.controller.signal);
      const shared = await Promise.all((await sharedEntries(project, true)).flatMap(entry => entry.files).sort().map(async file => {
        const info = await lstat(resolve(project.repo, project.subdir, file));
        return [file, info.size, info.mtimeMs, info.ctimeMs];
      }));
      return baseCheckKey([project.id, project.repo, commit.trim(), command, dir, preparationKey, ...(proof ? [proof.blobs, proof.names] : []),
        gate.key === 'tests', shared, process.version, process.platform, process.arch,
        process.platform === 'darwin' && project.gates?.sandbox !== false ? ['check-sandbox-login-files', host.store.root, Number(process.env.FOREMAN_PORT ?? 4317)] : false,
        process.env.PATH, process.env.LANG, process.env.LC_ALL, process.env.TZ, process.env.PLAYWRIGHT_BROWSERS_PATH,
        project.gates?.test_files_at_once ?? (await host.store.readSettings()).test_files_at_once]);
    })().catch(() => undefined) : undefined;
    const cached = key && !gate.run_base_again ? await readBaseCheck(host.store, key) : undefined;
    if (cached) return { problems: cached.problems, reused: { at: cached.at, task: cached.task, log: cached.log } };
    for (let folder = dir ? await workdir(taskCwd, dir) : taskCwd; ; folder = dirname(folder)) {
      const ignored = (await git(folder, ['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z', '--', '.'], ctx.controller.signal))
        .split('\0').filter(entry => entry.startsWith('!! ')).map(entry => entry.slice(3).replace(/\/$/, ''));
      for (const name of await readdir(folder)) {
        const source = join(folder, name);
        if (name !== 'node_modules' && !ignored.includes(relative(taskRoot, source))) continue;
        const target = join(path, relative(taskRoot, source));
        try { await symlink(source, target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      if (folder === taskRoot) break;
    }
    const { packages } = preparation;
    for (const folder of packages) {
      const source = resolve(taskCwd, folder, 'node_modules'), targetDir = resolve(baseCwd, folder);
      // The original revision may lack this directory or have a symlink in its place.
      if (await realpath(targetDir).catch(() => undefined) !== targetDir) continue;
      if (!await stat(source).then(entry => entry.isDirectory(), () => false)) continue;
      try { await symlink(source, join(targetDir, 'node_modules')); }
      catch (error) { if (!['EEXIST', 'ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    }
    const baseLog = (proof ? log.replace('.log', '-proof.log') : log).replace(/\.log$/, gate.run_base_again ? '-' + randomUUID() + '-base.log' : '-base.log');
    const result = await runCheck(host, ctx, command, baseCwd, join(dirname(await host.store.taskFile(ctx.id)), 'runs', baseLog), origin, 'The check on the original revision', tests && { ...tests, refreshIsolation: undefined }, false, undefined, gate.key === 'tests', gate.key === 'types');
    // An unusable baseline can never prove the task's problems predate the change.
    if (result.environment) return {
      problems: namedFailures(result.output, [baseCwd, path, await realpath(path)]),
      unusable: result.environment,
    };
    if (result.load_related?.retried === false) return { problems: [], unusable: result.detail };
    const proofProblems = proof ? proofFailures(result.output, proof.names) : [];
    if (proof && result.baseProofTimedOut) {
      ctx.controller.signal.throwIfAborted();
      const unfinished = (tests?.proofPassedWithChange ?? []).filter(name => !passedCases(result.output, [name]) && !proofFailures(result.output, [name]).length);
      return { problems: [...proofProblems, ...unfinished], unfinished: unfinished.length };
    }
    const reported = proof && (proofProblems.length || passedCases(result.output, proof.names, 'any'));
    if (wrapperUnavailable(proof, result)) return { problems: [], unusable: 'The test runner could not start.' };
    const startupError = (line: string) => cannotRun(line)
      || /(?:npm (?:err!|error) )?missing script:|(?:sh|bash|zsh): .*no such file or directory/i.test(line)
      || /^\s*Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package) ['"](?:@playwright\/test|playwright(?:-core)?)(?:\/[^'"]*)?['"]/im.test(line);
    if (!reported && result.exit && ([126, 127].includes(result.exit) || startupError(result.output))) {
      const reason = firstLine(result.output.split('\n').find(startupError) ?? result.output);
      return { problems: [], unusable: proof ? 'The test runner could not start: ' + reason + '.' : reason };
    }
    const problems = !result.exit || !proof && tests?.node && result.busy ? [] : proof ? proofProblems
      : problemLines(result.output, [baseCwd, path, await realpath(path)]);
    const environment = baseEnvironment(result.output, problems.length);
    ctx.controller.signal.throwIfAborted();
    // The shell wrapper reports signals as 128 + signal. Timeout tools can exit with 124.
    const output = stripVTControlCharacters(result.output);
    const incomplete = result.incomplete || result.exit === 124 || (result.exit > 128 && result.exit <= 192)
      || playwrightTimeout.test(output) || /\bTimed out waiting \d+(?:\.\d+)?s for the test suite to run\b/i.test(output);
    if (proof && (incomplete || result.exit && result.busy && !problems.length || environment)) return { problems: [], unusable: environment || 'The base run was interrupted or busy.' };
    if (proof && !result.exit && (!passedCases(output, proof.names) || proofProblems.length)) return { problems: [], unusable: selectionSkip };
    if (proof && result.exit && !problems.length) {
      const compile = /SyntaxError|ImportError|ModuleNotFoundError|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|does not provide an export|error TS\d+|failed to compile|cannot find .* in scope/i.test(output);
      return { problems: [], unusable: compile ? compileSkip : /No tests (?:found|ran)|collected 0 items/i.test(output) ? selectionSkip : 'No changed test failure could be identified on the base.' };
    }
    if (key && !environment && !incomplete && !result.busy && !result.load_related
      && (!result.exit || problems.length)) {
      await saveBaseCheck(host.store, key, { problems, at: new Date().toISOString(), task: ctx.id, log: baseLog });
    }
    return { problems, environment };
  } catch (error) {
    ctx.controller.signal.throwIfAborted();
    if (error instanceof TestsTimeout || error instanceof Interrupted || error instanceof MachineStillBusy || error instanceof Environment) throw error;
    return { problems: [], unusable: firstLine(error) };
  } finally {
    await removeCopy(host.store, project, { worktree: path, force: true });
  }
}
