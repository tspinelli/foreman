import { createHash } from 'node:crypto';
import type { Task } from '../core/types.ts';

export type Timing = { frames: number; longest_ms: number; long_tasks: number };
export type Baseline = { idle_frames?: number; data?: string; newPages?: Set<string> };
export const IDLE_FRAMES = 45;
export const SPEED_SCRIPT = `new Promise(resolve => {
  let frames = 0, longest = 0, longTasks = 0, frame;
  const observer = new PerformanceObserver(list => { longTasks += list.getEntries().length; });
  observer.observe({ type: 'longtask' });
  const start = performance.now(), end = start + 3000;
  let previous = start;
  function draw() {
    const now = performance.now();
    if (now >= end) return;
    frames++;
    longest = Math.max(longest, now - previous);
    previous = now;
    frame = requestAnimationFrame(draw);
  }
  frame = requestAnimationFrame(draw);
  setTimeout(() => {
    cancelAnimationFrame(frame);
    longTasks += observer.takeRecords().length;
    observer.disconnect();
    resolve({ frames, longest_ms: Math.round(Math.max(longest, end - previous)), long_tasks: longTasks });
  }, 3000);
})`;

export function dataPrint(tasks: { project: string; id: string; state?: string; title?: string }[]) {
  if (!tasks.every(t => typeof t?.project === 'string' && typeof t.id === 'string' && typeof t.state === 'string' && typeof t.title === 'string')) return;
  const rows = tasks.map(t => [t.project, t.id, t.state, t.title] as const)
    .sort(([p, id], [q, other]) => p.localeCompare(q) || id.localeCompare(other));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
}

export function compareSpeed(check: NonNullable<Task['page_check']>, before: Baseline, after: Baseline) {
  const idle = Math.min(before.idle_frames ?? Infinity, after.idle_frames ?? Infinity);
  if (idle < IDLE_FRAMES) check.notes.push(`Speed not measured: the Mac was too busy to time pages fairly (the blank page drew ${idle} frames in 3 seconds, fewer than ${IDLE_FRAMES}).`);
  else if (!before.data || !after.data) check.notes.push('Speed not compared: could not confirm the two copies hold the same data.');
  else if (before.data !== after.data) check.notes.push('Speed not compared: the two copies hold different data.');
  else if (before.idle_frames !== undefined && after.idle_frames !== undefined) {
    for (const page of check.pages) {
      const path = check.screenshots.find(s => s.page === page && s.side === 'after')?.path ?? page;
      const base = check.speed?.find(s => s.page === page && s.side === 'before');
      const task = check.speed?.find(s => s.page === page && s.side === 'after');
      if (before.newPages?.has(page)) {
        check.notes.push('Speed not compared on ' + path + ': there is no before.');
      } else if (base && task && task.frames < base.frames / 2) {
        check.would_block.push(path + ': Speed at rest fell from ' + base.frames + ' to ' + task.frames + ' frames in 3 seconds');
      }
    }
  }
}
