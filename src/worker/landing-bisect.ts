import type { Task } from '../core/types.ts';
import type { Check } from './landing.ts';

export interface BatchCheck {
  checked: boolean;
  test_ms: number;
  failure?: Check;
}

export async function narrowBatch(count: number, checkPrefix: (count: number) => Promise<BatchCheck | undefined>, failure: Check) {
  let green = 0, red = count;
  let passed: BatchCheck | undefined;
  // Keep a tested green/red pair even when a later member repairs an earlier failure.
  while (red - green > 1) {
    const middle = Math.floor((green + red) / 2);
    const result = await checkPrefix(middle);
    if (!result) return;
    if (result.failure) {
      red = middle;
      failure = result.failure;
    } else {
      green = middle;
      passed = result;
    }
  }
  return { index: green, failure, passed };
}

const running = new Map<string, number>();

export function markBatch(ids: string[]) {
  for (const id of ids) running.set(id, ids.length - 1);
}

export function clearBatch(ids: string[]) {
  for (const id of ids) running.delete(id);
}

export function batchWait(task: Pick<Task, 'id' | 'state'>) {
  const others = running.get(task.id);
  if (task.state === 'landing' && others) return `Landing with ${others} other ${others === 1 ? 'task' : 'tasks'}`;
}

export function batchFailureContext(siblings?: string[]) {
  return siblings?.length ? ` It also failed in the batch together with ${siblings.join(', ')}.` : '';
}
