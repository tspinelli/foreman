import { testsBudgetMinutes, testsBudgetStop } from '../core/stuck-reasons.ts';
import type { Task } from '../core/index.ts';
import type { Context } from './index.ts';
import { catchUp, sleptDuring } from './power-watch.ts';

export class BudgetStop extends Error {}
export class TestsTimeout extends BudgetStop {
  started = false;
  constructor(command: string) { super(testsBudgetStop + ' Running ' + command.slice(0, 240)); }
}

type Running = NonNullable<Context['running']>;
const concurrent = new WeakMap<Context, Set<Running>>();
function awakeTime(since: number) {
  const now = performance.now();
  return now - since - sleptDuring(since, now);
}
const elapsed = (run: Running) => Math.round(awakeTime(run.since));
const running = (ctx: Context) => ctx.running ? [ctx.running] : [...concurrent.get(ctx) ?? []];
const activeTime = (runs: Running[]) => runs.reduce((ms, run) => ms + elapsed(run), 0);

export function checkpointTime(ctx: Context) {
  // Keep non-test checks provisional until they finish, as they replay after a restart.
  return ctx.spent + activeTime(running(ctx).filter(run => !run.check));
}

export function checkpointTestsTime(ctx: Context) {
  return ctx.testsSpent + activeTime(running(ctx).filter(run => run.tests));
}

export function saveTestsTime(ctx: Context, session: string): Pick<Task, 'tests_spent_ms' | 'tests_round'> {
  return {
    tests_spent_ms: checkpointTestsTime(ctx) || undefined,
    tests_round: ctx.testsCommit ? { session, commit: ctx.testsCommit } : undefined,
  };
}

export function restoreTestsTime(task: Task, session: string) {
  const testsCommit = task.tests_round?.session === session ? task.tests_round.commit : undefined;
  return { testsCommit, testsSpent: testsCommit ? task.tests_spent_ms ?? 0 : 0 };
}

export function startTestsRound(ctx: Context, commit: string) {
  const parent = ctx.parallelParent ?? ctx;
  if (parent.testsCommit === commit) return;
  parent.testsCommit = commit;
  parent.testsSpent = 0;
}

export function testsLimit(task: Task) {
  return (task.tests_budget_minutes ?? testsBudgetMinutes) * 60000;
}

export function budgetReason(ctx: Context, task: Task): string | undefined {
  const runs = running(ctx);
  const work = runs.filter(run => !run.tests);
  if (task.state === 'landing' || !work.length) return;
  if (ctx.spent + activeTime(work) >= task.budget.minutes * 60000) return 'Ran out of its time budget.';
  if (ctx.tokens >= task.budget.tokens) return 'Ran out of its token budget.';
}

export function timeProcess(ctx: Context, task: Task, discardCheck?: () => boolean, tests = false, deadline?: AbortController, command = 'tests') {
  return () => {
    const parent = ctx.parallelParent ?? ctx;
    const run = { since: catchUp(), check: discardCheck !== undefined, tests };
    const jobs = ctx.parallelParent ? concurrent.get(parent) ?? new Set<Running>() : undefined;
    if (jobs) { jobs.add(run); concurrent.set(parent, jobs); }
    else ctx.running = run;
    // Stop only this command so the gate can still report earlier failures.
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const left = testsLimit(task) - checkpointTestsTime(parent);
      if (left > 0) timer = setTimeout(check, left);
      else {
        const error = new TestsTimeout(command);
        error.started = true;
        deadline!.abort(error);
      }
    };
    if (deadline) check();
    return () => {
      clearTimeout(timer);
      if (tests || !discardCheck?.()) {
        const reason = !ctx.controller.signal.aborted && budgetReason(parent, task);
        if (tests) parent.testsSpent += elapsed(run);
        else parent.spent += elapsed(run);
        if (reason) ctx.controller.abort(new BudgetStop(reason));
      }
      if (jobs) jobs.delete(run);
      else ctx.running = undefined;
    };
  };
}

export function timeChat(turn: AbortController, minutes: number) {
  let remaining = minutes * 60000;
  return () => {
    const started = catchUp();
    const error = new Error('The chat turn ran out of its time budget.');
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const left = remaining - awakeTime(started);
      if (left <= 0) turn.abort(error);
      else timer = setTimeout(check, left);
    };
    timer = setTimeout(check, remaining);
    return () => {
      clearTimeout(timer);
      remaining -= awakeTime(started);
      if (remaining <= 0) turn.abort(error);
    };
  };
}

export function releaseTaskSlotWait(ctx: Context) {
  ctx.building = undefined;
}
