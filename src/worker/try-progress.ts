import { appendFile } from 'node:fs/promises';
import type { ForemanStore, Task } from '../core/index.ts';
import { runningProcesses } from './job-needs.ts';

export async function tryPhase(value: NonNullable<Task['trying']>, buffer: string, step: string, line: string) {
  value.step = step;
  await appendFile(value.log!, line + '\n');
  return (buffer + line + '\n').slice(-262144);
}

export function otherWork(store: ForemanStore, selfId: string) {
  return [...new Set(runningProcesses(store).filter(job => job.task !== selfId).map(job => job.label))].slice(0, 3);
}

export function waitPhase(text: string, holder: string, others: string[]) {
  // The current scheduler reports shared-folder blockers in the reason text.
  const build = text.match(/\b(?:a build|the device build) for ([\w-]+)/i)?.[1]
    ?? (holder === 'the Mac' ? undefined : holder);
  if (build) return { step: 'Waiting for a build for ' + build, line: text };
  return {
    step: 'Waiting because the Mac is busy',
    line: others.length ? text + ' Other work running: ' + others.join(', ') + '.' : text,
  };
}

export function prepareStep(text: string, current?: string) {
  const holder = text.match(/^Waiting for (\S+) to finish preparing its copy\./)?.[1];
  if (holder) return 'Waiting for ' + holder;
  if (/repairing this copy once/i.test(text)) return 'Repairing the copy';
  if (/Installing CocoaPods|\bpod (install|update)\b/i.test(text) || current === 'Installing pods') return 'Installing pods';
  return 'Preparing the copy';
}
