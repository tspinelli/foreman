import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { commandCleanup } from './process-cleanup.ts';
import { commandPriority, processGroupAlive } from './runner.ts';

/** Keep the group leader stable, and hold the command until its ownership is on disk. */
export function heldCommand(command: string, cwd: string, env: NodeJS.ProcessEnv, background = false, cleanup?: Awaited<ReturnType<typeof commandCleanup>>) {
  const identity = cleanup?.marker ?? randomUUID();
  const invocation = commandPriority('/bin/sh', ['-c', 'read -r foreman_start || exit 1; /bin/sh -c "$1"; code=$?; exit "$code"', 'foreman-cmd-' + identity, command], background);
  const child = spawn(invocation.command, invocation.args, {
    cwd, detached: true, env: cleanup ? cleanup.environment(env) : { ...env, FOREMAN_COMMAND_ID: identity },
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  const owned = cleanup?.attach(child);
  if (owned) child.once('exit', () => {
    void owned.finish().catch(() => {}).finally(() => setImmediate(() => { child.stdout.destroy(); child.stderr.destroy(); }));
  });
  child.stdin.on('error', () => {});
  return Object.assign(child, { identity, owned });
}
/** One place that lists processes, so tests can stand in for ps without patching Node's child_process. */
export const ps = { run: (args: string[], options: { timeout: number; maxBuffer?: number }) => promisify(execFile)('/bin/ps', args, options) };
export async function ownsCommand(pid?: number, identity?: string): Promise<boolean | undefined> {
  if (!pid || !identity || !processGroupAlive(pid)) return false;
  try {
    const { stdout } = await ps.run(['-ww', '-p', String(pid), '-o', 'command='], { timeout: 1000 });
    const markers = stdout.split(/\s+/).filter(word => word.startsWith('foreman-cmd-'));
    return markers.length ? markers.includes('foreman-cmd-' + identity) : undefined;
  } catch { return processGroupAlive(pid) ? undefined : false; }
}
export async function stopCommand(pid: number, grace = 10000): Promise<void> {
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  const end = Date.now() + grace;
  while (processGroupAlive(pid) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
  if (processGroupAlive(pid)) try { process.kill(-pid, 'SIGKILL'); } catch {}
  const killed = Date.now() + 2000;
  while (processGroupAlive(pid) && Date.now() < killed) await new Promise(r => setTimeout(r, 25));
  if (processGroupAlive(pid)) throw new Error('The command could not be stopped.');
}

export interface BuildProcess { pid: number; command: string; owned: boolean }
/** Inspect process groups, so a child xcodebuild is found even if its launcher has exited. */
export async function findBuilds(folder: string, markers: { pid?: number; identity?: string }[] = []): Promise<BuildProcess[]> {
  const found = new Map<number, BuildProcess>();
  for (const marker of markers) if (await ownsCommand(marker.pid, marker.identity)) found.set(marker.pid!, { pid: marker.pid!, command: 'A build started by Foreman', owned: true });
  let stdout: string;
  try { ({ stdout } = await ps.run(['-axo', 'pid=,pgid=,command='], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 })); }
  catch { return [...found.values()]; }
  const processes = stdout.split('\n').map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean);
  const ownGroup = processes.find(row => Number(row![1]) === process.pid)?.[2];
  for (const process of processes) {
    const [, , group, command] = process!;
    const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(?:^|[\\s='\"])${escaped}(?=$|[\\s/'\"])`).test(command) || group === ownGroup) continue;
    const leader = processes.find(row => row![1] === group)?.[3] ?? '';
    found.set(Number(group), { pid: Number(group), command, owned: found.get(Number(group))?.owned || /(?:^|\s)foreman-cmd-[\w-]+(?:\s|$)/.test(leader) });
  }
  return [...found.values()];
}
/** Called only by an owner action; recheck the folder reference before signalling. */
export async function stopBuild(folder: string, pid: number): Promise<void> {
  const builds = await findBuilds(folder);
  if (!builds.some(build => build.pid === pid)) throw new Error('That build is no longer using this project’s build folder.');
  await stopCommand(pid);
}
