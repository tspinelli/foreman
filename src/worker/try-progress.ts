import { appendFile } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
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

export function waitPhase(text: string, others: string[]) {
  text = text.trim();
  const build = text.match(/\b(?:a build|the device build) for ([\w-]+)/i)?.[1];
  const waiting = text.match(/^Waiting (?:for (?!a free core\b|available resources\b)|its turn: ).+/i)?.[0];
  const detail = others.length ? 'Other work running: ' + others.join(', ') + '.' : '';
  return {
    step: build ? 'Waiting for a build for ' + build : waiting?.replace(/\.$/, '') ?? 'Waiting because the Mac is busy',
    line: [text && text.replace(/[^.!?]$/, last => last + '.'), detail].filter(Boolean).join(' '),
  };
}

export function buildIssueCounter() {
  const issues = { warnings: 0, errors: 0 };
  let partial = '';
  const feed = (chunk: string) => {
    const lines = (partial + chunk).split(/[\r\n]/);
    partial = lines.pop()!.slice(-8192);
    for (const raw of lines) {
      const line = stripVTControlCharacters(raw);
      if (/\bwarning:/i.test(line)) issues.warnings++;
      if (/\berror:/i.test(line)) issues.errors++;
    }
  };
  return { issues, feed, flush: () => feed('\n') };
}

export function prepareStep(text: string, current?: string) {
  const holder = text.match(/^Waiting for (\S+) to finish preparing its copy\./)?.[1];
  if (holder) return 'Waiting for ' + holder;
  if (/repairing this copy once/i.test(text)) return 'Repairing the copy';
  if (/Installing CocoaPods|\bpod (install|update)\b/i.test(text) || current === 'Installing pods') return 'Installing pods';
  return 'Preparing the copy';
}
