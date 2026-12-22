import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { join, relative, isAbsolute, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { atomicWrite } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';

type Store = Pick<ForemanStore, 'path'>;
export interface CleanupOptions {
  store: Store;
  root: string;
  groupOnly?: boolean;
  log?: (line: string) => unknown;
}
interface Identity { pid: number; started: string }
interface Process extends Identity { parent: number; group: number; uid: number; terminal: string; command: string }
interface Receipt { marker: string; root: string; leader?: Identity; processes: Identity[] }
const active = new Map<string, { root: string; stop: () => Promise<void> }>();
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const identity = ({ pid, started }: Identity) => ({ pid, started });
const same = (a: Identity | undefined, b: Identity) => a?.pid === b.pid && a.started === b.started;
const describe = (row: Pick<Process, 'command' | 'pid'>, action: string) => `Foreman ${action} ${row.command} (process ${row.pid}).`;
export function inFolder(root: string, cwd: string) {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

const probe = async (file: string, args: string[]) => {
  try { return (await promisify(execFile)(file, args, { timeout: 2000, maxBuffer: 8 * 1024 * 1024, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin' } })).stdout; }
  catch (error) {
    // lsof can return process records alongside a failed selection.
    if (file === '/usr/sbin/lsof' && (error as { code?: unknown }).code === 1) return (error as { stdout?: string }).stdout;
  }
};
async function readProcessRows(pids?: number[]) {
  if (pids && !pids.length) return [];
  const args = pids ? ['-p', pids.join(',')] : ['-ax'];
  const output = await probe('/bin/ps', [...args, '-o', 'pid=,ppid=,pgid=,uid=,tty=,state=,lstart=,comm=']);
  if (output === undefined) return;
  return output.split('\n').flatMap((line): Process[] => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\w+ +\w+ +\d+ +\d\d:\d\d:\d\d +\d{4})\s+(.+)$/.exec(line);
    if (!row || row[6].startsWith('Z')) return [];
    return [{ pid: +row[1], parent: +row[2], group: +row[3], uid: +row[4], terminal: row[5], started: row[7], command: row[8] }];
  });
}
export async function processRows(pids?: number[]) {
  return await processProbes.rows(pids) ?? [];
}
// A failed listing is unknown, never "no processes". Retry it before giving up.
async function listProcesses(tries = 1) {
  for (let i = 1; ; i++) {
    const rows = await processProbes.rows();
    if (rows || i >= tries) return rows;
    await sleep(250);
  }
}

export const noTerminal = (row: Process) => ['?', '??', '-'].includes(row.terminal);
const lsof = (...args: string[]) => probe('/usr/sbin/lsof', ['-nP', '-w', ...args]);
const pidFields = (output?: string) => (output ?? '').split('\n').flatMap(line => /^p\d+$/.test(line) ? [+line.slice(1)] : []);
export const portListeners = (port: number) => processProbes.listeners(port);
async function folders(pids: number[]) {
  const cwd = new Map<number, string>();
  if (!pids.length) return cwd;
  const output = await lsof('-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn');
  let pid = 0;
  for (const line of (output ?? '').split('\n')) {
    if (/^p\d+$/.test(line)) pid = +line.slice(1);
    if (line.startsWith('n/')) cwd.set(pid, line.slice(1));
  }
  return cwd;
}
export async function processFolder(pid: number) { return (await processProbes.folders([pid])).get(pid); }

// Discard the command arguments and retain only the ownership marker.
export const processProbes = {
  listeners: (port: number) => lsof('-iTCP:' + port, '-sTCP:LISTEN', '-Fp').then(pidFields),
  rows: readProcessRows,
  folders,
  async marker(pid: number) {
    const args = ['-ww', '-p', String(pid), '-o', 'command='];
    const command = (await probe('/bin/ps', args))?.trimEnd();
    if (!command) return;
    const full = await probe('/bin/ps', [process.platform === 'darwin' ? '-E' : 'e', ...args]);
    if (full?.startsWith(command + ' ')) return /(?:^|\s)FOREMAN_COMMAND_ID=([\da-f-]{36})(?=\s|$)/i.exec(full.slice(command.length))?.[1];
  },
};

const receiptFolder = (store: Store) => store.path('cache', 'command-ownership');
const receiptFile = (folder: string, marker: string) => join(folder, marker + '.json');
async function readReceipt(folder: string, marker: string): Promise<Receipt | undefined> {
  if (!uuid.test(marker)) return;
  try {
    const receipt: Receipt = JSON.parse(await readFile(receiptFile(folder, marker), 'utf8'));
    if (receipt.marker === marker && isAbsolute(receipt.root) && Array.isArray(receipt.processes)) return receipt;
  } catch { return; }
}

async function stopOwned(rows: Process[], root: string, allowed: () => boolean | Promise<boolean> = () => true, refresh?: () => Promise<Process[] | undefined>) {
  const send = async (targets: Process[], signal: NodeJS.Signals) => {
    if (!targets.length || !await allowed()) return [];
    const cwd = await processProbes.folders(targets.map(row => row.pid));
    const current = await processRows(targets.map(row => row.pid));
    return targets.filter(row => {
      if (!cwd.has(row.pid) || !inFolder(root, cwd.get(row.pid)!)) return false;
      const now = current.find(candidate => same(candidate, row));
      if (!now || !noTerminal(now)) return false;
      try { process.kill(row.pid, signal); return true; } catch { return false; }
    });
  };
  const stopped = await send(rows, 'SIGTERM');
  if (!stopped.length) return [];
  await sleep(1000);
  const remaining = await refresh?.() ?? stopped;
  const killed = await send(remaining, 'SIGKILL');
  for (let i = 0; killed.length && i < 20; i++) {
    if (!(await processRows(killed.map(row => row.pid))).some(row => killed.some(target => same(row, target)))) break;
    await sleep(25);
  }
  return [...stopped.filter(row => !killed.some(target => same(row, target))).map(row => describe(row, 'stopped')),
    ...killed.map(row => describe(row, 'force-killed'))];
}

async function stopGroup(group: number, rows: Process[], leader: Identity | undefined) {
  const members = async () => (await processProbes.rows())?.filter(row => row.group === group);
  const signal = async (value: NodeJS.Signals | 0) => {
    try { process.kill(-group, value); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return false;
      // macOS can still report a group while its last members are zombies.
      if (code === 'EPERM') {
        const live = await members();
        if (live?.length === 0) return false;
        if (value === 0 || value === 'SIGTERM') return true;
      }
      throw error;
    }
  };
  const wait = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && await signal(0)) await sleep(25);
  };
  if (!await signal('SIGTERM')) return [];
  await wait(1000);
  const alive = await signal(0);
  const remaining = alive ? await members() : [];
  leader ??= rows.find(row => row.pid === group);
  // A failed listing cannot veto escalation for a group we already own.
  const reused = leader && (remaining ?? await processRows([group])).some(row => row.pid === group && !same(leader, row));
  const killed = alive && !reused && await signal('SIGKILL');
  if (killed) {
    await wait(2000);
    const live = await signal(0) ? await members() : [];
    if (!live || live.some(row => !remaining || remaining.some(target => same(row, target)))) {
      throw new Error('The command group could not be stopped.');
    }
  }
  const stopped = rows.filter(row => row.group === group && !(killed && (!remaining || remaining.some(target => same(row, target)))));
  const lines = stopped.map(row => describe(row, 'stopped'));
  if (killed) lines.push(...(remaining?.length ? remaining : [{ pid: group, command: 'command group' }]).map(row => describe(row, 'force-killed')));
  return lines.length ? lines : [describe({ pid: group, command: 'command group' }, 'stopped')];
}

function descendants(rows: Process[], receipt: Receipt, currentCommand: boolean) {
  const found = new Set(rows.filter(row => same(receipt.leader, row) || receipt.processes.some(saved => same(saved, row))).map(row => row.pid));
  // Group membership still proves ancestry after the group leader exits.
  if (currentCommand && receipt.leader && !rows.some(row => row.pid === receipt.leader!.pid && !same(receipt.leader, row))) {
    for (const row of rows) if (row.group === receipt.leader.pid) found.add(row.pid);
  }
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const row of rows) if (found.has(row.parent)) found.add(row.pid);
  }
  return found;
}

function candidatesFor(rows: Process[], receipt: Receipt) {
  const first = receipt.leader ? Date.parse(receipt.leader.started) : NaN;
  const uid = process.geteuid?.();
  return rows.filter(row => row.uid === uid && noTerminal(row) && row.pid !== process.pid
    && (!Number.isFinite(first) || Date.parse(row.started) >= first));
}

async function capture(folder: string, receipt: Receipt, atEnd: boolean, currentCommand = false, groupOnly = false, snapshot?: Process[]) {
  const saved = JSON.stringify(receipt);
  const save = () => atEnd || JSON.stringify(receipt) !== saved ? atomicWrite(receiptFile(folder, receipt.marker), JSON.stringify(receipt)) : undefined;
  const rows = snapshot ?? await listProcesses(atEnd ? 3 : 1);
  // Keep the saved identities when the listing failed.
  if (!rows) { await save(); return; }
  const found = descendants(rows, receipt, currentCommand);
  if (atEnd && !groupOnly) {
    const candidates = candidatesFor(rows, receipt).filter(row => !found.has(row.pid));
    const pids = candidates.map(row => row.pid);
    // Only the marker in the process's own environment proves ownership here.
    const cwd = await processProbes.folders(pids);
    if (pids.length && !cwd.size) { await save(); return; }
    await Promise.all(candidates.map(async row => {
      const path = cwd.get(row.pid);
      if (!found.has(row.pid) && path && inFolder(receipt.root, path) && await processProbes.marker(row.pid) === receipt.marker) found.add(row.pid);
    }));
  }
  const owned = rows.filter(row => found.has(row.pid) && (!groupOnly || row.group === receipt.leader?.pid));
  receipt.processes = owned.map(identity);
  await save();
  return owned;
}

async function forgetIfGone(folder: string, receipt: Receipt) {
  // Delete the proof of ownership only after a listing shows nothing left.
  const rows = await processProbes.rows(receipt.processes.map(row => row.pid));
  if (!rows || rows.some(row => receipt.processes.some(saved => same(saved, row)))) return;
  await rm(receiptFile(folder, receipt.marker), { force: true });
}

async function finishCommand(folder: string, receipt: Receipt, options: Pick<CleanupOptions, 'log' | 'groupOnly'>, listed: Process[] | undefined, group?: number) {
  const rows = listed ?? [];
  // Keep ancestry evidence before stopping the group and reparenting its children.
  const found = descendants(rows, receipt, Boolean(group));
  for (const row of rows) {
    if (found.has(row.pid) && (!options.groupOnly || row.group === group) && !receipt.processes.some(saved => same(saved, row))) {
      receipt.processes.push(identity(row));
    }
  }
  const escaped = async (snapshot?: Process[]) => (await capture(folder, receipt, true, false, false, snapshot))?.filter(row => row.group !== group);
  const [groupResult, atEnd] = await Promise.allSettled([
    group ? stopGroup(group, rows, receipt.leader) : Promise.resolve([]),
    options.groupOnly ? Promise.resolve([]) : escaped(listed),
  ]);
  let listedAll = false;
  try {
    const groupLines = groupResult.status === 'fulfilled' ? groupResult.value : [];
    for (const line of groupLines) await options.log?.(line);
    if (atEnd.status === 'rejected') throw atEnd.reason;
    // Catch children that escaped the group while it was stopping.
    const captured = !options.groupOnly && groupLines.length ? await escaped() ?? atEnd.value : atEnd.value;
    const targets = captured ?? rows.filter(row => !options.groupOnly && found.has(row.pid) && row.group !== group);
    for (const line of await stopOwned(targets, receipt.root, undefined, escaped)) await options.log?.(line);
    if (groupResult.status === 'rejected') throw groupResult.reason;
    listedAll = Boolean(captured) && (Boolean(listed) || !options.groupOnly);
  } finally {
    if (listedAll) await forgetIfGone(folder, receipt);
  }
}

export async function commandCleanup(options: CleanupOptions) {
  const folder = await receiptFolder(options.store), root = await realpath(options.root), marker = randomUUID();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const receipt: Receipt = { root, marker, processes: [] };
  return {
    marker,
    environment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      return { ...env, FOREMAN_COMMAND_ID: marker };
    },
    attach(child: ChildProcess) {
      let timer: NodeJS.Timeout | undefined;
      let pending: Promise<unknown> | undefined;
      let finished: Promise<void> | undefined;
      const record = (atEnd: boolean) => capture(folder, receipt, atEnd, true, options.groupOnly);
      const ready = (async () => {
        if (child.pid) {
          const [row] = await processRows([child.pid]);
          if (row) receipt.leader = identity(row);
        }
        await atomicWrite(receiptFile(folder, marker), JSON.stringify(receipt));
        // Record descendants from the first moment, then back off to every 2 seconds.
        let delay = 0;
        const poll = () => {
          if (finished) return;
          timer = setTimeout(() => {
            pending = record(false).catch(() => {}).finally(() => { pending = undefined; poll(); });
          }, delay).unref();
          delay = Math.min(Math.max(delay * 2, 100), 2000);
        };
        poll();
      })();
      ready.catch(() => {});
      const finish = () => finished ??= (async () => {
        clearTimeout(timer);
        await ready.catch(() => {});
        await pending;
        try {
          const rows = await listProcesses(3);
          const reused = receipt.leader && rows?.some(row => row.pid === child.pid && !same(receipt.leader, row));
          await finishCommand(folder, receipt, options, rows, reused ? undefined : child.pid);
        } finally { active.delete(marker); }
      })();
      active.set(marker, { root, stop: finish });
      child.once('exit', () => { void finish().catch(() => {}); });
      return { ready, finish, stop: finish };
    },
  };
}

export async function recoverCleanup(options: Pick<CleanupOptions, 'store' | 'log'>, marker?: string, savedPid?: number) {
  if (!marker) return;
  const folder = await receiptFolder(options.store);
  const receipt = await readReceipt(folder, marker);
  if (!receipt) return;
  const current = active.get(marker);
  let stopped: Promise<void> | undefined;
  const stop = () => stopped ??= (async () => {
    const rows = await listProcesses(3), leader = receipt.leader;
    const group = leader && rows && !rows.some(row => row.pid === leader.pid && !same(leader, row)) && rows.some(row =>
      row.group === leader.pid && (same(leader, row) || receipt.processes.some(saved => same(saved, row)))) ? leader.pid : undefined;
    await finishCommand(folder, receipt, options, rows, group);
  })();
  return {
    running: async () => {
      const pid = receipt.leader?.pid ?? savedPid;
      if (!pid) return false;
      if (receipt.leader) {
        const [row] = await processRows([pid]);
        if (row) return same(receipt.leader, row);
      }
      // A failed ps (including at launch) is not an exit. Probe only the leader
      // so surviving children cannot keep an exited command running forever.
      try { process.kill(pid, 0); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
    },
    stop: current?.stop ?? stop,
  };
}

export async function stopLeftover(store: Store, holder: Process, root: string, idle: () => Promise<boolean>, legacyMarker?: string) {
  const folder = await receiptFolder(store);
  const names = await readdir(folder).catch(() => [] as string[]);
  const receipts = (await Promise.all(names.filter(name => name.endsWith('.json')).map(name => readReceipt(folder, name.slice(0, -5)))))
    .filter((receipt): receipt is Receipt => Boolean(receipt && inFolder(root, receipt.root)));
  const rows = await processRows();
  if (receipts.some(receipt => receipt.leader && rows.some(row => same(receipt.leader, row)))) return [];
  const available = async () => await idle() && ![...active.values()].some(command => inFolder(root, command.root));
  const marker = await processProbes.marker(holder.pid);
  for (const receipt of receipts) {
    const id = receipt.marker;
    const proof = async (row: Process) => receipt.processes.some(saved => same(saved, row))
      || (row.pid === holder.pid ? marker === id : await processProbes.marker(row.pid) === id);
    if (!await proof(holder)) continue;
    const targets = [holder];
    for (let pid = holder.parent; pid > 1;) {
      const parent = rows.find(row => row.pid === pid);
      const cwd = parent && await processFolder(parent.pid);
      if (!parent || !cwd || !inFolder(root, cwd) || !noTerminal(parent) || !await proof(parent)) break;
      targets.push(parent);
      pid = parent.parent;
    }
    const stopped = await stopOwned(targets, root, available);
    if (stopped.length) await forgetIfGone(folder, receipt);
    return stopped;
  }
  if (legacyMarker && uuid.test(legacyMarker) && legacyMarker === marker && !active.has(legacyMarker) && !names.includes(legacyMarker + '.json')) {
    return stopOwned([holder], root, available);
  }
  return [];
}
