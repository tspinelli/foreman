import { execFile } from 'node:child_process';
import { readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { loginFiles } from '../core/secrets.ts';

const sandboxExec = '/usr/bin/sandbox-exec';
const sandboxMarker = 'FOREMAN_CHECK_SANDBOXED';

const profile = `(version 1)
(allow default)
(allow process-exec (with no-sandbox) (literal "/bin/ps"))
(deny network-outbound (remote tcp (param "FOREMAN_ENDPOINT")))
(deny file-write* (subpath (param "FOREMAN_ROOT")))`;

export interface CheckSandbox { root: string; port: number; logins: string[] }
export class BlockedLoginRead extends Error {}

// Every name a login path can appear under: as written, resolved, and with ~.
async function loginPaths(root: string, env: NodeJS.ProcessEnv) {
  const home = resolve(env.HOME || homedir()), ssh = join(home, loginFiles.ssh);
  const names = (await readdir(ssh, { withFileTypes: true }).catch(() => [])).filter(entry => !entry.isDirectory()).map(entry => entry.name);
  const keys = names.filter(name => !name.endsWith('.pub') && (name.startsWith('id_') || names.includes(name + '.pub')));
  const paths = [resolve(root, loginFiles.foreman), join(home, loginFiles.github), join(home, loginFiles.netrc), ...keys.map(name => join(ssh, name)),
    ...[join(home, '.codex'), env.CODEX_HOME].flatMap(dir => dir ? resolve(dir, loginFiles.codex) : []),
    ...[join(home, '.claude'), env.CLAUDE_CONFIG_DIR].flatMap(dir => dir ? resolve(dir, loginFiles.claude) : [])];
  paths.push(...await Promise.all(paths.map(path => realpath(path).catch(() => path))));
  return [...new Set([...paths, ...paths.filter(path => path.startsWith(home + '/')).map(path => '~' + path.slice(home.length))])];
}

export function refusedLoginRead({ logins }: CheckSandbox, output: string) {
  const login = new RegExp(`(?<![\\w./~-])(?:${logins.map(path => RegExp.escape(path)).join('|')})(?:/[^\\s'":,;)]+)?(?![\\w./~-])`);
  for (const line of stripVTControlCharacters(output).split('\n')) {
    const path = /\b(?:EPERM|EACCES|operation not permitted|permission denied)\b/i.test(line) && login.exec(line)?.[0];
    if (path) return 'Foreman blocked reading a login file (' + path + '). Checks cannot read saved logins, so the test needs a dummy file instead.';
  }
}

export async function checkSandbox(root: string, port: number, enabled?: boolean, env = process.env): Promise<CheckSandbox | undefined> {
  if (process.platform !== 'darwin' || enabled === false) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Foreman could not start macOS check protection: its listening port is invalid.');
  }
  const logins = await loginPaths(root, env);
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
  return { root, port, logins };
}

export function sandboxCommand(sandbox: CheckSandbox, command: string, args: string[]) {
  const logins = sandbox.logins.filter(path => path.startsWith('/')).map(path => '(subpath ' + JSON.stringify(path) + ')').join(' ');
  return {
    command: sandboxExec,
    args: ['-D', 'FOREMAN_ENDPOINT=*:' + sandbox.port, '-D', 'FOREMAN_ROOT=' + sandbox.root, '-p', profile + '\n(deny file-read-data ' + logins + ')',
      '/usr/bin/env', sandboxMarker + '=1', command, ...args],
  };
}
