import { spawn, execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { atomicWrite, shellQuote } from '../core/files.ts';
import { ForemanError } from '../core/types.ts';
import { subscriptionEnvironment } from '../worker/runner.ts';
import { body } from './http.ts';

const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const proxyHeaders = ['tailscale-user-login', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-user', 'x-real-ip'];
export function fromThisMac(req: Pick<IncomingMessage, 'method' | 'headers' | 'socket'>) {
  // A local proxy that strips forwarding headers and rewrites Host to localhost is indistinguishable from a local browser.
  const { headers, socket } = req, host = headers.host ?? '';
  if (!['127.0.0.1', '::1'].includes(socket.remoteAddress ?? '') || !localHost.test(host) || proxyHeaders.some(h => h in headers)) return false;
  if ('sec-fetch-site' in headers && headers['sec-fetch-site'] !== 'same-origin') return false;
  if (req.method !== 'POST') return true;
  const origin = headers.origin?.toLowerCase();
  return origin === 'http://' + host.toLowerCase() || origin === 'https://' + host.toLowerCase();
}

type Step = 'node' | 'git' | 'claude' | 'codex';
type Command = [string, ...string[]];
const quote = (s: string) => /^[\w@/:.=-]+$/.test(s) ? s : shellQuote(s);
const display = (cmd: Command) => cmd.map(quote).join(' ');
const startWith = (binary: string) => `PATH=${quote(dirname(binary))}:"$PATH" npm start`;
const childEnv = (): NodeJS.ProcessEnv => ({ ...subscriptionEnvironment(), NONINTERACTIVE: '1', SUDO_ASKPASS: '/usr/bin/false' });
const machine = {
  home: homedir(), executable: process.execPath, exists: existsSync,
  miseData: resolve(process.env.MISE_DATA_DIR || join(homedir(), '.local/share/mise')), node: process.versions.node,
  stamp: (path: string) => { try { const { mtimeMs, size } = statSync(path); return `${mtimeMs}:${size}`; } catch { return ''; } },
  resolve: (path: string) => { try { return realpathSync(path); } catch { return path; } },
  findCommand: (name: string) => (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)
    .map(dir => resolve(homedir(), dir, name)).find(path => {
      try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
    }),
  folders: (path: string) => readdirSync(path),
  readCommand: (command: Command) => execFileSync(command[0], command.slice(1), {
    encoding: 'utf8', timeout: 3000, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], cwd: homedir(),
  }).trim(),
};
type Machine = typeof machine;
type Plan = { manager: string; label: string; command: string; installs: boolean; next: string; commands: Command[]; binary?: string; stable?: string; executable?: () => string };
const probes = new WeakMap<Machine, Map<string, string>>();

function probe(mac: Machine, command: Command) {
  if (!mac.exists(command[0])) return '';
  const key = JSON.stringify([command, mac.stamp(mac.resolve(command[0]))]);
  let results = probes.get(mac);
  if (!results) probes.set(mac, results = new Map());
  if (!results.has(key)) {
    let output = '';
    try { output = mac.readCommand(command); } catch { /* The binary could not report a version. */ }
    results.set(key, output);
  }
  return results.get(key)!;
}

// Compare against the executable Node will report after restart, including behind a Volta shim.
function installedNode(binary: string, version: string, mac = machine) {
  if (binary === join(mac.home, '.volta/bin/node')) {
    const release = version.match(/^v(\d+\.\d+\.\d+)$/)?.[1];
    if (!release) throw new Error('Could not identify the Node version installed by Volta. Check the output and try again.');
    binary = join(mac.home, '.volta/tools/image/node', release, 'bin/node');
    if (!mac.exists(binary)) throw new Error('Could not find the Node installed by Volta. Check the install and try again.');
  }
  return mac.resolve(binary);
}

function plan(manager: string, label: string, commands: Command[], next: string, executable?: () => string): Plan {
  return { manager, label, commands, command: commands.map(display).join(' && '), next, installs: Boolean(executable) || manager === 'apple', executable };
}

export function setupPlan(step: Step, mac: Machine = machine): Plan {
  if (step === 'git') return plan('apple', 'Install Git', [['/usr/bin/xcode-select', '--install']], 'macOS shows its own install window. Follow it, then come back here.');
  if (step === 'claude' || step === 'codex') {
    const brew = mac.findCommand('brew') ?? ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find(mac.exists);
    const name = step === 'claude' ? 'Claude' : 'Codex';
    const npm = join(dirname(mac.executable), 'npm');
    if (!brew && !mac.exists(npm)) throw new ForemanError('Homebrew and npm are missing. Install one on this Mac, then try again.');
    const command: Command = brew ? [brew, 'install', '--cask', step === 'claude' ? 'claude-code' : 'codex']
      : [npm, 'install', '-g', step === 'claude' ? '@anthropic-ai/claude-code' : '@openai/codex'];
    return plan(brew ? 'homebrew' : 'npm', 'Install ' + name, [command], name + ' is installed. Sign in next.',
      () => mac.findCommand(step) ?? join(dirname(brew ?? npm), step));
  }
  const path = mac.resolve(mac.executable), install = nodeInstallPlan(mac, path);
  let preferred: string | undefined;
  try { preferred = install.executable?.(); } catch { /* No installed binary in this manager's folder. */ }
  for (const binary of new Set([preferred, '/opt/homebrew/bin/node', '/opt/homebrew/opt/node/bin/node', '/usr/local/bin/node', '/usr/local/opt/node/bin/node'])) {
    if (!binary || !mac.exists(binary)) continue;
    const version = probe(mac, [binary, '--version']);
    const major = Number(version.match(/^v(\d+)\./)?.[1]);
    if (major >= 26) return { manager: 'existing', binary: installedNode(binary, version, mac), stable: binary, label: '', commands: [], installs: false, command: startWith(binary),
      next: `Node ${major} is already installed at ${binary}, but Foreman was started with Node ${mac.node} from ${mac.executable}. Use the setup button below to switch to it.` };
  }
  return install;
}

function nodeInstallPlan(mac: Machine, path: string): Plan {
  const { home } = mac, label = 'Update Node to 26';
  const update = (manager: string, commands: Command[], binary: () => string, next = '') => plan(manager, label, commands, next, binary);
  function newest(root: string, suffix = 'bin/node') {
    return () => {
      const versions = mac.folders(root).filter(v => Number(v.match(/^v?(\d+)\.\d+\.\d+$/)?.[1]) >= 26)
        .sort((a, b) => b.replace(/^v/, '').localeCompare(a.replace(/^v/, ''), 'en', { numeric: true }));
      const version = versions.find(v => mac.exists(join(root, v, suffix)));
      if (!version) throw new Error('Could not find Node 26 after the install. Check the output and try again.');
      return join(root, version, suffix);
    };
  }
  const nvm = join(home, '.nvm/versions/node');
  if (path.startsWith(nvm + '/')) return update('nvm', [['/bin/zsh', '-fc',
    'export NVM_DIR="$HOME/.nvm" && source "$NVM_DIR/nvm.sh" && nvm install 26 && nvm alias default 26']], newest(nvm));
  const fnm = path.startsWith(home + '/') && path.match(/^(.*\/\.?fnm\/node-versions)\//);
  if (fnm) return update('fnm', [['fnm', 'install', '26'], ['fnm', 'default', '26']], newest(fnm[1], 'installation/bin/node'));
  if (path.startsWith(join(home, '.volta') + '/')) return update('volta', [[join(home, '.volta/bin/volta'), 'install', 'node@26']], () => join(home, '.volta/bin/node'));
  const asdf = join(home, '.asdf/installs/nodejs');
  if (path.startsWith(asdf + '/')) {
    const bin = mac.exists(join(home, '.asdf/bin/asdf')) ? join(home, '.asdf/bin/asdf') : 'asdf';
    const probeBin = bin === 'asdf' ? mac.findCommand(bin) : bin;
    const version = probeBin ? probe(mac, [probeBin, '--version']) : '';
    const legacy = Number(version.match(/^v?0\.(\d+)\./)?.[1]) < 16;
    return update('asdf', [[bin, 'install', 'nodejs', 'latest:26'], [bin, ...(legacy ? ['global'] : ['set', '-u']), 'nodejs', 'latest:26']], newest(asdf));
  }
  const mise = join(mac.miseData, 'installs/node');
  const miseBin = [join(home, '.local/bin/mise'), '/opt/homebrew/bin/mise', '/usr/local/bin/mise'].find(mac.exists);
  const miseUpdate = (bin: string) => update('mise', [[bin, 'install', 'node@26'], [bin, 'use', '--global', 'node@26']], newest(mise));
  if (path.startsWith(mise + '/') || path.startsWith(mac.resolve(mise) + '/')) return miseUpdate(miseBin ?? 'mise');
  const cellar = path.match(/^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/);
  if (!cellar && miseBin && mac.exists(mac.miseData)) return miseUpdate(miseBin);
  const prefix = (cellar ? [cellar[1]] : ['/opt/homebrew', '/usr/local']).find(p => mac.exists(p + '/bin/brew'));
  const official = path === '/usr/local/bin/node';
  if (prefix) {
    const brew = prefix + '/bin/brew', formula = cellar?.[2];
    const commands: Command[] = formula === 'node' ? [[brew, 'upgrade', 'node']] : [[brew, 'install', 'node']];
    if (formula && formula !== 'node') {
      commands.unshift([brew, 'unlink', formula]);
      commands.push([brew, 'link', 'node']);
    }
    const next = official ? 'The old /usr/local/bin/node may still come first in Terminal. If that old installer file blocks Homebrew, remove it with rm -i /usr/local/bin/node. This may need your Mac password.' : '';
    return update(cellar ? 'homebrew' : official ? 'official' : 'none', commands, () => prefix + '/bin/node', next);
  }
  return plan(official ? 'official' : 'none', 'Open the Node download page', [['/usr/bin/open', 'https://nodejs.org/en/download/current']],
    "Foreman can't update Node by itself on this Mac because it needs your Mac password. Download the macOS installer for Node 26 from that page, open it and follow its steps. Then come back here.");
}

export function fixPreview(step: Step) {
  const { label, command, installs, next } = setupPlan(step);
  return { label, command, installs, next };
}

export function loginNode(home = machine.home, mac = machine) {
  const plist = join(home, 'Library/LaunchAgents/dev.foreman.plist');
  if (mac.exists(plist)) {
    try { return mac.readCommand(['/usr/bin/plutil', '-extract', 'ProgramArguments.0', 'raw', '-o', '-', plist]); } catch { /* Unreadable login item. */ }
  }
  return '';
}

// A login item on a stable link (Homebrew's bin/node) already runs the new Node once the link points at it.
export function loginUses(node: string, target: string, stable = target, mac = machine) {
  return Boolean(node && target && (node === stable || mac.resolve(node) === target));
}

export function restartText(binary: string, mac = machine, stable = binary) {
  const node = loginNode(mac.home, mac);
  return `Node 26 or newer is installed at ${binary}. ` + (node && !loginUses(node, binary, stable, mac)
    ? 'Choose Start at login with the new Node to update the login item and restart Foreman.'
    : 'Choose Restart Foreman to use it.');
}

export async function signIn(agent: unknown, cacheDir: string, open = (cmd: string, args: string[]): Promise<unknown> =>
  promisify(execFile)(cmd, args, { env: childEnv() })) {
  if (agent !== 'claude' && agent !== 'codex') throw new ForemanError('Choose Claude or Codex.');
  const path = join(cacheDir, `sign-in-${agent}.command`);
  await atomicWrite(path, '#!/bin/zsh -l\n' + (agent === 'claude' ? 'claude /login' : 'codex login') + '\n');
  await chmod(path, 0o755);
  await open('/usr/bin/open', ['-a', 'Terminal', path]);
}

type Job = { step: Step; state: 'running' | 'done' | 'failed' | 'needs you'; command: string; output: string; message: string; verified?: string; stable?: string };
const launch = (cmd: Command) => {
  const env = childEnv();
  // npm's shebang also needs the Node beside this npm on PATH.
  if (cmd[0] === join(dirname(process.execPath), 'npm')) env.PATH = dirname(process.execPath) + delimiter + (env.PATH ?? '');
  return spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], detached: true, cwd: homedir(), env });
};
const brewNode = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(node(?:@\d+)?)\/(\d+)[^/]*\/bin\/node$/;
function brewNodeLinks(path: string) {
  const cellar = path.match(brewNode);
  return cellar ? [`${cellar[1]}/bin/node`, `${cellar[1]}/opt/${cellar[2]}/bin/node`] : [];
}

export class SetupFix {
  job: Job | null = null;
  #mac: Machine;
  constructor(mac = machine) { this.#mac = mac; }
  #node() {
    const mac = this.#mac;
    if (Number.parseInt(mac.node) >= 26) {
      const verified = mac.resolve(mac.executable);
      if (!mac.exists(verified)) return;
      const brew = brewNodeLinks(verified).find(path => mac.exists(path) && mac.resolve(path) === verified);
      const shim = join(mac.home, '.volta/bin/node');
      const image = join(mac.home, '.volta/tools/image/node', mac.node, 'bin/node');
      if (!brew && mac.exists(shim) && mac.resolve(image) === verified) {
        try {
          if (mac.readCommand([shim, '--version']) === 'v' + mac.node) return { verified, stable: shim };
        } catch { /* The shim could not report its version. */ }
      }
      return { verified, stable: brew ?? verified };
    }
    const existing = this.job?.verified ? { binary: this.job.verified, stable: this.job.stable } : setupPlan('node', mac);
    const { binary, stable = binary } = existing;
    if (binary && stable && mac.exists(binary) && mac.exists(stable)) return { verified: binary, stable };
  }
  /** The resolved Node that Foreman reports as its path after restarting. */
  restartTarget() { return this.#node()?.verified ?? ''; }
  /** The unresolved path to write into the login item, so a Homebrew upgrade does not remove it. */
  loginTarget() { return this.#node()?.stable ?? ''; }
  loginCurrent(node: string) {
    const mac = this.#mac, running = mac.resolve(mac.executable);
    if (Number.parseInt(mac.node) >= 26 && brewNodeLinks(running).includes(node) && mac.exists(node)) {
      const current = mac.resolve(node).match(brewNode), original = running.match(brewNode)!;
      if (current && current[1] === original[1] && current[2] === original[2] && Number(current[3]) >= 26) return true;
    }
    return loginUses(node, this.restartTarget(), this.loginTarget() || undefined, mac);
  }
  async request(req: IncomingMessage) {
    if (!fromThisMac(req)) throw new ForemanError('Open setup on this Mac to run that command.', 403);
    const { step } = await body(req);
    if (step !== 'node' && step !== 'git' && step !== 'claude' && step !== 'codex') throw new ForemanError('Choose Node, Git, Claude or Codex.');
    if (step === 'node' && Number.parseInt(process.versions.node) >= 26) throw new ForemanError('This Node is already ready.', 409);
    return this.start(step, setupPlan(step));
  }
  start(step: Step, fix: Plan, run = launch, restart = restartText) {
    if (!fix.commands.length) throw new ForemanError(fix.next, 409);
    if (this.job?.state === 'running') throw new ForemanError('A setup command is already running.', 409);
    const job: Job = this.job = { step, state: 'running', command: fix.command, output: '', message: '' };
    const deadline = Date.now() + 20 * 60_000;
    let recovery = '';
    async function execute(cmd: Command) {
      if (cmd.some(arg => /\bsudo\b/i.test(arg))) throw new Error('Foreman cannot run a command that uses sudo.');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('The setup command timed out.');
      const child = run(cmd);
      let problem = '', needsOwner = false, stdout = '';
      const stop = (message: string) => {
        if (problem) return;
        problem = message;
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* Already closed. */ }
      };
      const timer = setTimeout(() => stop('The setup command timed out.'), remaining);
      for (const stream of [child.stdout, child.stderr]) {
        let tail = '';
        stream.setEncoding('utf8').on('data', (chunk: string) => {
          if (problem) return;
          const line = tail + chunk;
          tail = line.slice(-40);
          job.output = (job.output + chunk.replace(/\r\n?/g, '\n')).slice(-65536).split('\n').slice(-200).join('\n');
          if (stream === child.stdout) stdout = (stdout + chunk).slice(-4096);
          if (/\b(?:sudo|password|passphrase)\b/i.test(line)) {
            needsOwner = true;
            stop('This command needs your permission. Copy it and run it in Terminal on this Mac, then come back here.');
          }
        });
      }
      try {
        const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
        if (needsOwner) job.state = 'needs you';
        if (problem) throw new Error(problem);
        // Apple can exit nonzero after successfully requesting its graphical installer.
        if (code !== 0 && !(step === 'git' && /install requested for command line developer tools/i.test(job.output))) throw new Error(`The command failed${code == null ? '' : ' with exit code ' + code}. Check the output and try again.`);
        return stdout.trim();
      } finally { clearTimeout(timer); }
    }
    void (async () => {
      for (const command of fix.commands) {
        await execute(command);
        const [brew, action, formula] = command;
        if (fix.manager === 'homebrew' && action === 'unlink') {
          recovery = ` Homebrew unlinked ${formula}. If Terminal can no longer find Node, restore it by running:\n${display([brew, 'link', formula, '--force'])}`;
        }
      }
      job.message = fix.next;
      if (fix.executable) {
        const binary = fix.executable();
        const version = await execute([binary, '--version']);
        if (step === 'node') {
          if (!(Number(version.match(/^v(\d+)\./)?.[1]) >= 26)) throw new Error(`Expected Node 26 or newer at ${binary}, but found ${version || 'no version'}.`);
          job.verified = installedNode(binary, version, this.#mac);
          job.stable = binary;
          job.message = restart(job.verified, undefined, binary);
        }
      } else if (step === 'node') {
        job.message += ' After installing Node, come back here to restart Foreman.';
      }
      job.state = 'done';
    })().catch(error => {
      if (job.state !== 'needs you') job.state = 'failed';
      job.message = error.message + (job.verified ? '' : recovery);
    });
    return job;
  }
}
