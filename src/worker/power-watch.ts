import { execFile } from 'node:child_process';
import type { ForemanStore, TaskEvent } from '../core/index.ts';

type PowerStore = Pick<ForemanStore, 'appendEvent' | 'changes'>;
type Gap = { from: number; to: number; monoFrom: number; monoTo: number; charged: number; handled: boolean };
type Battery = { onBattery?: boolean; lastPoll?: number; polling?: boolean; sent?: boolean; notice?: boolean; running: boolean };

export const powerSampleMs = 1000;
const batteryMessage = 'On battery: closing the lid will pause running work';
const gaps: Gap[] = [];
const batteries = new WeakMap<PowerStore, Battery>();
let previous: { wall: number; mono: number } | undefined;
let previousTasks = new Set<string>();

export function catchUp(mono = performance.now(), wall = Date.now()) {
  const before = previous;
  // Only detect gaps once the regular machine sampler is running.
  if (!before) return mono;
  previous = { wall, mono };
  const elapsed = wall - before.wall;
  const jumpedForward = elapsed - (mono - before.mono) >= 30_000;
  if (elapsed - powerSampleMs >= 120_000 || jumpedForward) {
    gaps.push({ from: before.wall, to: wall, monoFrom: before.mono, monoTo: mono,
      charged: Math.max(0, mono - before.mono - powerSampleMs), handled: false });
  }
  while (gaps.length && gaps[0].to < wall - 2 * 86_400_000) gaps.shift();
  return mono;
}

export function sleptDuring(sinceMono: number, nowMono: number) {
  if (!previous) return 0;
  catchUp(nowMono);
  return gaps.reduce((ms, gap) => ms + Math.max(0,
    Math.min(nowMono, gap.monoTo) - Math.max(sinceMono, gap.monoFrom, gap.monoTo - gap.charged)), 0);
}

export function sleptBetween(from: number, to: number) {
  catchUp();
  return gaps.some(gap => gap.to > from && gap.from < to);
}

export function sleptToday(now: number) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return gaps.reduce((ms, gap) => ms + Math.max(0, Math.min(now, gap.to) - Math.max(midnight, gap.from)), 0);
}

function readBattery(): Promise<boolean | undefined> {
  return new Promise(resolve => {
    execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 1500, env: { LC_ALL: 'C' } }, (error, stdout) => {
      const source = error ? '' : stdout.split('\n', 1)[0];
      resolve(source.includes("'Battery Power'") ? true : source.includes("'AC Power'") ? false : undefined);
    });
  });
}

export function batteryNotice(store: PowerStore) {
  if (batteries.get(store)?.notice) return { kind: 'battery', text: batteryMessage, href: '/machine' };
}

export function onPowerChange(store: PowerStore, listener: () => void) {
  store.changes.on('power-notice', listener);
  return () => store.changes.off('power-notice', listener);
}

async function batteryTick(store: PowerStore, running: boolean, now: number, read: typeof readBattery, send?: (text: string) => Promise<void>) {
  const battery = batteries.get(store) ?? { running };
  batteries.set(store, battery);
  battery.running = running;
  const updateNotice = () => {
    const notice = battery.running && battery.onBattery === true;
    if (notice === Boolean(battery.notice)) return;
    battery.notice = notice;
    store.changes.emit('power-notice');
  };
  if (!running) updateNotice();
  if (battery.polling) return;
  if (battery.lastPoll === undefined || now < battery.lastPoll || now - battery.lastPoll >= (running ? 10_000 : 60_000)) {
    battery.lastPoll = now;
    battery.polling = true;
    try {
      const onBattery = await read();
      if (onBattery !== undefined) battery.onBattery = onBattery;
      if (onBattery === false) battery.sent = false;
    } finally { battery.polling = false; }
  }
  updateNotice();
  if (battery.notice && !battery.sent && send) {
    battery.sent = true;
    await send(batteryMessage + '.');
  }
}

export async function powerTick(store: PowerStore, { running, activeTasks }: { running: boolean; activeTasks: string[] },
  { read = readBattery, send }: { read?: typeof readBattery; send?: (text: string) => Promise<void> } = {}) {
  const now = Date.now(), mono = performance.now();
  previous ??= { wall: now, mono };
  catchUp(mono, now);
  const tasks = new Set(activeTasks);
  const writes = [];
  for (const gap of gaps) {
    if (gap.handled) continue;
    gap.handled = true;
    const { from, to } = gap;
    const event: TaskEvent = { t: new Date(to).toISOString(), type: 'slept',
      text: `The Mac slept from ${new Date(from).toLocaleString()} to ${new Date(to).toLocaleString()}.`, data: { from, to } };
    for (const task of tasks) {
      if (previousTasks.has(task)) writes.push(store.appendEvent(task, event));
    }
  }
  previousTasks = tasks;
  await Promise.all([...writes, batteryTick(store, running, now, read, send)]);
}
