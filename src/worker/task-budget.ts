import { testsBudgetMinutes, testsBudgetStop } from '../core/stuck-reasons.ts';
import type { Task } from '../core/index.ts';
import type { Context } from './index.ts';
import { catchUp, sleptDuring } from './power-watch.ts';

export class BudgetStop extends Error {}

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

// Replayed tests still share the allowance with the time already used before a restart.
export function checkpointTestsTime(ctx: Context) {
  return ctx.testsSpent + activeTime(running(ctx).filter(run => run.tests));
}

function testsLimit(task: Task) {
  return (task.tests_budget_minutes ?? testsBudgetMinutes) * 60000;
}

export function requireTestsTime(ctx: Context, task: Task) {
  if (checkpointTestsTime(ctx.parallelParent ?? ctx) < testsLimit(task)) return;
  const error = new BudgetStop(testsBudgetStop);
  ctx.controller.abort(error);
  throw error;
}

export function budgetReason(ctx: Context, task: Task): string | undefined {
  const runs = running(ctx);
  if (runs.some(run => run.tests) && checkpointTestsTime(ctx) >= testsLimit(task)) return testsBudgetStop;
  const work = runs.filter(run => !run.tests);
  if (task.state === 'landing' || !work.length) return;
  if (ctx.spent + activeTime(work) >= task.budget.minutes * 60000) return 'Ran out of its time budget.';
  if (ctx.tokens >= task.budget.tokens) return 'Ran out of its token budget.';
}

export function timeProcess(ctx: Context, task: Task, discardCheck?: () => boolean, tests = false) {
  return () => {
    const parent = ctx.parallelParent ?? ctx;
    const run = { since: catchUp(), check: discardCheck !== undefined, tests };
    const jobs = ctx.parallelParent ? concurrent.get(parent) ?? new Set<Running>() : undefined;
    if (jobs) { jobs.add(run); concurrent.set(parent, jobs); }
    else ctx.running = run;
    return () => {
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
