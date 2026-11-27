import type { Task } from '../core/index.ts';
import type { Context } from './index.ts';

export class BudgetStop extends Error {}

type Running = NonNullable<Context['running']>;
const concurrent = new WeakMap<Context, Set<Running>>();
const elapsed = (run: Running) => Math.round(performance.now() - run.since);
const running = (ctx: Context) => ctx.running ? [ctx.running] : [...concurrent.get(ctx) ?? []];
const activeTime = (ctx: Context, checks: boolean) => running(ctx).reduce((ms, run) => ms + (checks || !run.check ? elapsed(run) : 0), 0);

export function checkpointTime(ctx: Context) {
  // A check is replayed from scratch after a restart. Keep its time provisional until it ends.
  return ctx.spent + activeTime(ctx, false);
}

export function budgetReason(ctx: Context, task: Task): string | undefined {
  if (task.state === 'landing' || !running(ctx).length) return;
  if (ctx.spent + activeTime(ctx, true) >= task.budget.minutes * 60000) return 'Ran out of its time budget.';
  if (ctx.tokens >= task.budget.tokens) return 'Ran out of its token budget.';
}

export function timeProcess(ctx: Context, task: Task, discardCheck?: () => boolean) {
  return () => {
    const parent = ctx.parallelParent ?? ctx;
    const run = { since: performance.now(), check: discardCheck !== undefined };
    const jobs = ctx.parallelParent ? concurrent.get(parent) ?? new Set<Running>() : undefined;
    if (jobs) { jobs.add(run); concurrent.set(parent, jobs); }
    else ctx.running = run;
    return () => {
      if (!discardCheck?.()) {
        const reason = !ctx.controller.signal.aborted && budgetReason(parent, task);
        parent.spent += elapsed(run);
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
    const started = performance.now();
    const error = new Error('The chat turn ran out of its time budget.');
    const timer = setTimeout(() => turn.abort(error), remaining);
    return () => {
      clearTimeout(timer);
      remaining -= performance.now() - started;
      if (remaining <= 0) turn.abort(error);
    };
  };
}

export function releaseTaskSlotWait(ctx: Context) {
  ctx.building = undefined;
}
