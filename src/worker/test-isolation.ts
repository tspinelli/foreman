import { checkEnvironment, environmentReport, namedFailures, serverFailure } from './busy-port.ts';
import type { IsolationEvidence } from '../core/test-isolation.ts';
import type { Project } from '../core/types.ts';
import type { ForemanStore } from '../core/store.ts';
import { TestsTimeout } from './task-budget.ts';
import { cannotRun, problemLines } from './checks.ts';
import { learnedRuleInEffect, recordLearnedRule, runAloneRule } from './learned-rules.ts';
import { failedTestFiles, nodeFailures, nodeCommand, parallelFiles, testSlot, type TestRun } from './related-tests.ts';

export interface Confirmation {
  confirmed: string[];
  unconfirmed?: string[];
  flaky: string[];
  learned?: string[];
  busy?: boolean;
  cannotRun?: boolean;
  environment?: string;
  output?: string;
}

export const confirmationLimit = 3;
export const busyTestDetail = ' Flaky test failure while the Mac was overloaded. Foreman skipped isolation learning.';

export function failedRetry(retry: { exit: number; output: string }, problems: string[]): Confirmation {
  return { output: retry.output, confirmed: problems.length ? problems : ['Command exited with status ' + retry.exit + '.'], flaky: [] };
}

export function refreshQueuedTests(tests: TestRun | undefined, command: string, project: Project) {
  if (!tests?.refreshIsolation || command !== tests.command) return;
  return async () => {
    const next = await tests.refreshIsolation?.();
    if (!next) return;
    Object.assign(tests, next);
    return { tests: testSlot(tests, tests.command, project) };
  };
}

export async function confirmNodeFailures(
  store: ForemanStore, project: string, task: string, tests: TestRun, output: string, cwd: string,
  roots: string[], added: string[], baseline: string[], parallelBusy: boolean,
  run: (command: string, index: number) => Promise<{ exit: number; output: string; busy: boolean; environment?: string }>,
): Promise<Confirmation> {
  const node = tests.node!;
  const failures = nodeFailures(tests, output, cwd);
  const files = failedTestFiles(tests, output, cwd);
  if (!files.length) {
    return { confirmed: added.length ? added : [output.trim().split('\n')[0] || 'The test command failed without identifying a test file.'], flaky: [] };
  }
  const parallel = parallelFiles(tests);
  const confirmed: string[] = [], passed: string[] = [], evidence: IsolationEvidence[] = [];
  let busy = false;
  for (const [index, file] of files.entries()) {
    let retry;
    try { retry = await run(node.retryFile?.(file) ?? nodeCommand(node, [file], true), index); }
    catch (error) {
      if (!(error instanceof TestsTimeout)) throw error;
      const remaining = failures.filter(f => f.file && files.slice(index).includes(f.file));
      const pending = problemLines(remaining.map(f => 'FAIL ' + f.test).join('\n'), roots);
      return { confirmed, flaky: passed, unconfirmed: pending.filter(line => !baseline.includes(line)) };
    }
    const environment = await rerunEnvironment(store, retry, roots, baseline);
    if (environment) return environment;
    if (retry.exit && cannotRun(retry.output)) return { confirmed: [retry.output.trim().split('\n')[0]], flaky: [], cannotRun: true };
    if (retry.exit) {
      const problems = problemLines(retry.output, roots);
      confirmed.push(...(problems.length ? problems.filter(line => parallelBusy || retry.busy || !baseline.includes(line)) : failedRetry(retry, []).confirmed));
    } else {
      passed.push(file);
      busy ||= parallelBusy || retry.busy;
      const reason = failures.find(failure => failure.file === file && failure.test !== file && !failure.test.endsWith('/' + file))
        ?? failures.find(failure => failure.file === file);
      if (reason && !parallelBusy && !retry.busy && parallel.includes(file)) evidence.push({ ...reason, file, at: Date.now(), task });
    }
  }
  const learned = evidence.length ? await store.recordTestIsolation(project, evidence) : [];
  for (const { file, test } of evidence) if (learned.includes(file)) {
    await recordLearnedRule(store, runAloneRule, file, `Would run alone: ${file}. It failed beside other tests in ${task} (${test}) and passed alone.`);
  }
  const inEffect = learned.length > 0 && await learnedRuleInEffect(store, runAloneRule);
  return { confirmed, flaky: passed, learned: inEffect ? learned : [], busy };
}

export async function rerunEnvironment(store: ForemanStore, result: { exit: number; output: string; environment?: string }, roots: string[], baseline: string[]): Promise<Confirmation | undefined> {
  if (result.environment) return { environment: result.environment, cannotRun: true, confirmed: [], flaky: [] };
  const startup = result.exit && serverFailure(result.output);
  if (!startup) return;
  const { message } = await checkEnvironment(store, startup);
  const failures = namedFailures(result.output, roots);
  return { environment: environmentReport(message, failures, { problems: baseline }), cannotRun: true, confirmed: failures, flaky: [] };
}
