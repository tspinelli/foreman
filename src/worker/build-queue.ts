import { mkdir, readFile, writeFile, rename, rm, mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { processGroupAlive, processIdentity } from './runner.ts';
import { ownsCommand, stopCommand } from './command.ts';

interface Owner { id: string; owner: number; owner_identity?: string; token: string; build_pid?: number; build_identity?: string }
interface Waiting { id: string; signal: AbortSignal; recoveringPid?: number; grant: (release: () => void) => void; reject: (reason: unknown) => void; notify: (id: string) => void; abort: () => void }
let active: string | undefined, activePid: number | undefined, activeOwner: Owner | undefined;
let acquiring = false;
const waiting: Waiting[] = [];
const root = () => process.env.FOREMAN_BUILD_LOCK_DIR || join(tmpdir(), `foreman-native-build-${process.getuid?.() ?? 'user'}`);
const lock = () => join(root(), 'running');
const live = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as any).code === 'EPERM'; } };
const record = (token: string, temporary = false) => join(lock(), `owner-${token}.${temporary ? 'tmp' : 'json'}`);
async function owner(): Promise<Owner | undefined> {
  try { const file = (await readdir(lock())).find(name => /^owner-[\w-]+\.json$/.test(name)); return file ? JSON.parse(await readFile(join(lock(), file), 'utf8')) : undefined; } catch { return; }
}
function holder() {
  try { const file = readdirSync(lock()).find(name => /^owner-[\w-]+\.json$/.test(name)); return file ? (JSON.parse(readFileSync(join(lock(), file), 'utf8')) as Owner).id : undefined; } catch { return; }
}
async function save(value: Owner) {
  await writeFile(record(value.token, true), JSON.stringify(value)); await rename(record(value.token, true), record(value.token));
}
async function ownerAlive(value: Owner) {
  if (!live(value.owner)) return false;
  const identity = value.owner_identity ? await processIdentity(value.owner) : undefined;
  return !identity || identity === value.owner_identity;
}
async function retire(token: string) {
  // Delete only this owner's names. rmdir can never remove a contender's populated lock.
  await rm(record(token, true), { force: true }); await rm(record(token), { force: true });
  try { await rmdir(lock()); } catch (error: any) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
}
async function wait(signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, 100);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) { signal.removeEventListener('abort', stop); stop(); }
  });
}
async function machineSlot(entry: Waiting): Promise<Owner> {
  await mkdir(root(), { recursive: true, mode: 0o700 });
  const value: Owner = { id: entry.id, owner: process.pid, owner_identity: await processIdentity(process.pid), token: randomUUID(), ...(entry.recoveringPid ? { build_pid: entry.recoveringPid } : {}) };
  const candidate = await mkdtemp(join(root(), 'claim-'));
  await writeFile(join(candidate, `owner-${value.token}.json`), JSON.stringify(value));
  try {
    for (;;) {
      if (entry.signal.aborted) throw entry.signal.reason;
      try { await rename(candidate, lock()); return value; }
      catch (error: any) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
      const current = await owner();
      if (current) entry.notify(current.id);
      // A populated directory is installed atomically. Unknown/corrupt ownership stays locked.
      if (current && !await ownerAlive(current)) {
        const latest = await owner();
        if (latest?.token === current.token && !await ownerAlive(latest)) {
          const building = latest.build_pid && processGroupAlive(latest.build_pid);
          if (building && entry.recoveringPid === latest.build_pid) {
            value.build_pid = latest.build_pid; value.build_identity = latest.build_identity;
            const recovered = join(candidate, `owner-${value.token}.json`);
            await writeFile(recovered, JSON.stringify(value)); await rename(recovered, record(value.token));
            await retire(latest.token); return value;
          }
          if (building && latest.build_identity && (await owner())?.token === latest.token && await ownsCommand(latest.build_pid, latest.build_identity)) await stopCommand(latest.build_pid!);
          if (!latest.build_pid || !processGroupAlive(latest.build_pid)) await retire(latest.token);
        }
      }
      await wait(entry.signal);
    }
  } finally { await rm(candidate, { recursive: true, force: true }); }
}
async function next() {
  if (active || acquiring || !waiting.length) return;
  const entry = waiting.shift()!; acquiring = true;
  try {
    const value = await machineSlot(entry);
    entry.signal.removeEventListener('abort', entry.abort);
    active = entry.id; activeOwner = value; activePid = value.build_pid;
    let released = false;
    entry.grant(() => {
      if (released) return; released = true;
      const release = async () => {
        const marked = activeOwner ?? value;
        if (marked.build_pid && processGroupAlive(marked.build_pid) && marked.build_identity && await ownsCommand(marked.build_pid, marked.build_identity)) await stopCommand(marked.build_pid);
        while (marked.build_pid && processGroupAlive(marked.build_pid)) await wait(new AbortController().signal);
        const ownRecord = await readFile(record(value.token), 'utf8').then(text => JSON.parse(text) as Owner, () => undefined);
        if (ownRecord?.token === value.token) await retire(value.token);
        active = undefined; activePid = undefined; activeOwner = undefined;
        await next();
      };
      void release().catch(() => {});
    });
  } catch (error) { entry.signal.removeEventListener('abort', entry.abort); entry.reject(error); }
  finally { acquiring = false; if (!active) void next(); }
}
/** A machine-wide native build slot shared by all Foreman instances for this user. */
export function queueBuild(id: string, signal: AbortSignal, recoveringPid?: number) {
  const waitingFor = active ?? holder();
  let notify!: (id: string) => void;
  const waitingForSlot = new Promise<string>(resolve => { notify = resolve; });
  // A second manager may adopt this exact verified group, never a different build of the same task.
  if (recoveringPid && activePid === recoveringPid) return { waitingFor: undefined, waiting: waitingForSlot, ready: Promise.resolve(() => {}) };
  if (waitingFor) notify(waitingFor);
  const ready = new Promise<() => void>((grant, reject) => {
    const entry: Waiting = { id, signal, recoveringPid, grant, reject, notify, abort: () => {
      const index = waiting.indexOf(entry);
      if (index !== -1) { waiting.splice(index, 1); reject(signal.reason ?? new Error('Stopped waiting for the build.')); }
    } };
    if (signal.aborted) { reject(signal.reason); return; }
    waiting.push(entry); signal.addEventListener('abort', entry.abort, { once: true }); void next();
  });
  return { waitingFor, waiting: waitingForSlot, ready };
}
/** Persist the held command's group before its start gate opens. */
export async function markBuildPid(pid: number, identity?: string) {
  activePid = pid;
  if (activeOwner) { activeOwner = { ...activeOwner, build_pid: pid, build_identity: identity }; await save(activeOwner); }
}
export async function acquireBuildSlot(id: string, signal: AbortSignal, onWait?: (id: string) => Promise<void>) {
  const slot = queueBuild(id, signal);
  void slot.waiting.then(holder => onWait?.(holder)).catch(() => {});
  return slot.ready;
}

export function buildSlotBusy() { return Boolean(active || acquiring || holder()); }
