import type { Context } from './index.ts';
import { BudgetStop } from './task-budget.ts';

export class Paused extends Error {}

type Job<T> = (ctx: Context, fail: () => Promise<void>) => Promise<T>;

export async function verifyJobs<T>(parent: Context, jobs: Job<T>[], failed: (value: T) => boolean) {
  const controllers = jobs.map(() => new AbortController());
  // Wait for cancelled processes to exit before baseline checks, repairs or a new commit.
  const cancelled = new Error('Another check failed.');
  let first: number | undefined;
  const finished = controllers.map(() => Promise.withResolvers<void>());
  const fail = async (index: number) => {
    if (first === undefined) {
      first = index;
      controllers.forEach((controller, i) => { if (i !== index) controller.abort(cancelled); });
    }
    if (first === index) await Promise.all(finished.filter((_, i) => i !== index).map(item => item.promise));
  };
  const results = await Promise.all(jobs.map(async (job, index) => {
    const controller = controllers[index];
    const signal = AbortSignal.any([parent.controller.signal, controller.signal]);
    const local = { controller: { signal, abort: (reason?: unknown) => reason instanceof BudgetStop
      ? parent.controller.abort(reason) : controller.abort(reason) }, parallelParent: parent, building: undefined };
    const ctx = new Proxy(parent, {
      get: (target, key) => Reflect.get(Object.hasOwn(local, key) ? local : target, key),
      set: (target, key, value) => Reflect.set(Object.hasOwn(local, key) ? local : target, key, value),
    });
    try {
      const value = await job(ctx, () => fail(index));
      signal.throwIfAborted();
      if (failed(value)) await fail(index);
      return { index, value };
    } catch (error) {
      if (signal.reason !== cancelled) {
        if (!(error instanceof Paused)) await fail(index);
        return { index, error };
      }
      return { index, cancelled: true as const };
    } finally { finished[index].resolve(); }
  }));
  parent.controller.signal.throwIfAborted();
  const order = (result: typeof results[number]) =>
    result.error instanceof Paused ? 2 : Number(result.index === first);
  return results.sort((a, b) => order(a) - order(b));
}
