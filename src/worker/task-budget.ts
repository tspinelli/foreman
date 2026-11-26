import type { Task } from '../core/index.ts';
import type { Context } from './index.ts';

export class BudgetStop extends Error {}

const elapsed = (ctx: Context) => ctx.running ? Math.round(performance.now() - ctx.running.since) : 0;

export function checkpointTime(ctx: Context) {
  // A check is replayed from scratch after a restart. Keep its time provisional until it ends.
  return ctx.spent + (ctx.running?.check ? 0 : elapsed(ctx));
}

export function budgetReason(ctx: Context, task: Task): string | undefined {
  if (task.state === 'landing' || !ctx.running) return;
  if (ctx.spent + elapsed(ctx) >= task.budget.minutes * 60000) return 'Ran out of its time budget.';
  if (ctx.tokens >= task.budget.tokens) return 'Ran out of its token budget.';
}

export function timeProcess(ctx: Context, task: Task, discardCheck?: () => boolean) {
  return () => {
    ctx.running = { since: performance.now(), check: discardCheck !== undefined };
    return () => {
      if (!discardCheck?.()) {
        const reason = !ctx.controller.signal.aborted && budgetReason(ctx, task);
        ctx.spent += elapsed(ctx);
        if (reason) ctx.controller.abort(new BudgetStop(reason));
      }
      ctx.running = undefined;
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
