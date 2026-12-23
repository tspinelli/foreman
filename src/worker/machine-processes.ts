import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const services = {
  fseventsd: 'The Mac’s file-change service (fseventsd)',
  mds: 'Spotlight indexing',
  backupd: 'Time Machine',
  photoanalysisd: 'Photos analysis',
};

export type ProcessReading = { name: string; cpu: number; bytes: number };
let recent: { at: number; result: ReturnType<typeof sampleProcesses> } | undefined;

export const processFields = 'pid=,ppid=,uid=,pcpu=,rss=,lstart=,comm=';
export const processOptions = { timeout: 3000, maxBuffer: 4 * 1024 ** 2, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };

export function parseProcesses(stdout: string) {
  return stdout.split('\n').flatMap(line => {
    const parsed = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/.exec(line);
    if (!parsed) return [];
    const [, pid, parent, uid, cpu, rss, started, executable] = parsed;
    const start = Date.parse(started);
    if (!Number.isFinite(start)) return [];
    return [{ pid: Number(pid), parent: Number(parent), uid: Number(uid), name: basename(executable), executable,
      cpu: Number(cpu), bytes: Number(rss) * 1024, start }];
  });
}

async function sampleProcesses() {
  const { stdout } = await exec('/bin/ps', ['-axww', '-o', processFields], processOptions);
  const rows = parseProcesses(stdout);
  const parents = new Map(rows.map(row => [row.pid, row.parent]));
  const owned = (pid: number) => {
    while (pid > 0) {
      if (pid === process.pid) return true;
      const parent = parents.get(pid);
      if (!parent || parent === pid) break;
      pid = parent;
    }
    return false;
  };
  const reading = ({ name, cpu, bytes }: ProcessReading) => ({ name, cpu, bytes });
  const cpuTop = rows.reduce<(typeof rows)[number] | undefined>((best, row) => !best || row.cpu > best.cpu ? row : best, undefined);
  const memoryTop = rows.reduce<(typeof rows)[number] | undefined>((best, row) => !best || row.bytes > best.bytes ? row : best, undefined);
  return {
    rows,
    cpuTop: cpuTop && cpuTop.cpu > 0 && !owned(cpuTop.pid) ? reading(cpuTop) : undefined,
    memoryTop: memoryTop && !owned(memoryTop.pid) ? reading(memoryTop) : undefined,
    services: Object.keys(services).flatMap(name => {
      const matching = rows.filter(row => row.name === name);
      return matching.length ? [{ name, cpu: matching.reduce((n, row) => n + row.cpu, 0), bytes: matching.reduce((n, row) => n + row.bytes, 0) }] : [];
    }),
  };
}

export function machineProcesses() {
  if (!recent || Date.now() - recent.at >= 30_000) recent = { at: Date.now(), result: sampleProcesses() };
  return recent.result;
}
