import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

const sandboxExec = '/usr/bin/sandbox-exec';
const sandboxMarker = 'FOREMAN_CHECK_SANDBOXED';

const profile = `(version 1)
(allow default)
(allow process-exec (with no-sandbox) (literal "/bin/ps"))
(deny network-outbound (remote tcp (param "FOREMAN_ENDPOINT")))
(deny file-write* (subpath (param "FOREMAN_ROOT")))`;

export interface CheckSandbox { root: string; port: number }

export async function checkSandbox(root: string, port: number, enabled?: boolean): Promise<CheckSandbox | undefined> {
  if (process.platform !== 'darwin' || enabled === false) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Foreman could not start macOS check protection: its listening port is invalid.');
  }
  try {
    root = await realpath(root);
  } catch (error) {
    throw new Error('Foreman could not start macOS check protection: Foreman could not resolve its data folder.', { cause: error });
  }
  if (process.env[sandboxMarker] === '1') {
    // A marked check inherits the outer profile when macOS refuses to apply a second one.
    const inherited = await promisify(execFile)(sandboxExec, ['-p', '(version 1) (allow default)', '/usr/bin/true'], { env: {}, timeout: 2000 })
      .then(() => false, error => error.code === 71 && error.stderr?.trim() === 'sandbox-exec: sandbox_apply: Operation not permitted');
    if (inherited) return;
  }
  return { root, port };
}

export function sandboxCommand(sandbox: CheckSandbox, command: string, args: string[]) {
  return {
    command: sandboxExec,
    args: ['-D', 'FOREMAN_ENDPOINT=*:' + sandbox.port, '-D', 'FOREMAN_ROOT=' + sandbox.root, '-p', profile,
      '/usr/bin/env', sandboxMarker + '=1', command, ...args],
  };
}
