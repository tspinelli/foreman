import { setTimeout as sleep } from 'node:timers/promises';
import type { Task } from '../core/index.ts';
import { sleptBetween } from './power-watch.ts';

export const sleepResumed = 'Resumed after the Mac was asleep';
export const sleepTimeout = /\b(?:timed out|timeout(?:error)?|ETIMEDOUT)\b/i;

export function canResumeAfterSleep(task: Task) {
  return !task.feature_work && !task.stopping && !task.landing && task.state !== 'landing' &&
    !task.snapshot_update?.inspect && task.snapshot_update?.state !== 'started';
}

async function networkAnswers(url: string, signal: AbortSignal) {
  try {
    await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    return true;
  } catch { return false; }
}

export async function resumeAfterSleep<T>(run: () => Promise<T>, task: () => Promise<Task>, currentSignal: () => AbortSignal,
  activity: (waiting: boolean) => Promise<void>, probe = networkAnswers,
  delay = (signal: AbortSignal) => sleep(30_000, undefined, { signal })) {
  const started = Date.now();
  try { return await run(); }
  catch (error) {
    const signal = currentSignal();
    const message = error instanceof Error ? error.message : String(error);
    if (signal.aborted || !sleepTimeout.test(message) || !sleptBetween(started, Date.now())) throw error;
    const current = await task();
    if (!canResumeAfterSleep(current)) throw error;
    const url = /\bgit fetch failed\b/i.test(message) ? 'https://github.com/' :
      current.agent === 'claude' ? 'https://api.anthropic.com/' : 'https://chatgpt.com/';
    await activity(true);
    while (!await probe(url, signal)) {
      signal.throwIfAborted();
      await delay(signal);
    }
    signal.throwIfAborted();
    if (!canResumeAfterSleep(await task())) throw error;
    await activity(false);
    return run();
  }
}
