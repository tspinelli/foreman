import type { Task } from '../core/index.ts';
import type { Context } from './index.ts';

export function budgetReason(ctx: Context, task: Task): string | undefined {
  if (task.state === 'landing' || ctx.building) return;
  if (ctx.spent + Date.now() - ctx.started >= task.budget.minutes * 60000) return 'Ran out of its time budget.';
  if (ctx.tokens >= task.budget.tokens) return 'Ran out of its token budget.';
}

export function resumeBudget(ctx: Context) {
  if (ctx.building) { ctx.started += Date.now() - ctx.building; ctx.building = undefined; }
}
