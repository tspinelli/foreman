import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { processIdentity, processGroupAlive } from '../src/worker/runner.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { setMachineReader } from '../src/worker/machine.ts';
import { setSchedulerMachineReader } from '../src/worker/scheduler-admission.ts';

const buildLock = await mkdtemp(join(tmpdir(), 'foreman-machine-build-test-'));
process.env.FOREMAN_BUILD_LOCK_DIR = buildLock;
const derivedData = await mkdtemp(join(tmpdir(), 'foreman-derived-data-test-'));
process.env.FOREMAN_DERIVED_DATA = derivedData;
after(() => rm(derivedData, { recursive: true, force: true }));
setMachineReader(() => ({ cores: 4, memory: 16 * 1024 ** 3, load: [0, 0, 0] }));
export const idleSchedulerReading = async () => ({ cores: 4, memory: 16 });
setSchedulerMachineReader(idleSchedulerReading);
after(() => { setMachineReader(); setSchedulerMachineReader(); });
after(() => rm(buildLock, { recursive: true, force: true }));

// macOS refuses a profile inside another one, so live profile tests cannot run inside a protected check.
export function profileUnavailable() {
  if (process.platform !== 'darwin') return 'macOS check protection requires sandbox-exec';
  const probe = childProcess.spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], { encoding: 'utf8', timeout: 2000 });
  return probe.stderr?.includes('sandbox_apply: Operation not permitted') && 'macOS refused to apply the profile inside this sandbox';
}

// The managed test sandbox denies ps. Stub only that OS lookup; commands and signals stay real.
if (!await processIdentity(process.pid)) {
  const original = childProcess.execFile, execute = promisify(original), spawn = childProcess.spawn;
  const markers = new Map<number, string>();
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args), marker = args[2]?.env?.FOREMAN_COMMAND_ID;
    if (child.pid && marker) markers.set(child.pid, marker);
    return child;
  }) as typeof spawn;
  const replacement = (...args: any[]) => original(...args as Parameters<typeof original>);
  replacement[promisify.custom] = async (file: string, args: string[], options: any) => {
    if (file !== '/bin/ps') return execute(file, args, options);
    const pid = Number(args[args.indexOf('-p') + 1]);
    if (!processGroupAlive(pid)) throw new Error('Process is gone');
    return { stdout: `foreman-cmd-${markers.get(pid) ?? 'unrelated'}`, stderr: '' };
  };
  // The fixture provides the promise overload through promisify.custom, not Node’s __promisify__ declaration.
  childProcess.execFile = replacement as unknown as typeof original;
  syncBuiltinESMExports();
}
