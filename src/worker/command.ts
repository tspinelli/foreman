import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { spawn, execFile } from 'node:child_process';
import { processGroupAlive } from './runner.ts';

/** Keep the group leader stable, and hold the command until its ownership is on disk. */
export function heldCommand(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  const identity = randomUUID();
  const child = spawn('/bin/sh', ['-c', 'read -r foreman_start || exit 1; /bin/sh -c "$1"; code=$?; exit "$code"', 'foreman-cmd-' + identity, command], { cwd, env: { ...env, FOREMAN_COMMAND_ID: identity }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  return Object.assign(child, { identity });
}
export async function ownsCommand(pid?: number, identity?: string): Promise<boolean | undefined> {
  if (!pid || !identity || !processGroupAlive(pid)) return false;
  try {
    const { stdout } = await promisify(execFile)('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], { timeout: 1000 });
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
