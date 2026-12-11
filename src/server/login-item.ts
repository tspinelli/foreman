import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { installLoginItem, uninstallLoginItem } from '../../scripts/install-login-item.ts';

export type LoginItemOptions = Parameters<typeof installLoginItem>[0] & {
  launchctl?: string; spawnReload?: typeof spawn; uid?: number; exit?: () => void;
};

export function reloadCommand(label: string, domain: string, plist: string): [string, string[]] {
  return ['/bin/sh', ['-c', '/bin/sleep 1; /bin/launchctl bootout "$1" && /bin/launchctl bootstrap "$2" "$3"', 'foreman-reload', label, domain, plist]];
}

/** Only user LaunchAgents; the executable and filesystem roots are injectable for tests. */
export class LoginItem {
  readonly options: LoginItemOptions;
  needsReload = false;
  constructor(options: LoginItemOptions = {}) { this.options = options; }
  get home() { return this.options.home ?? homedir(); }
  get domain() { return `gui/${this.options.uid ?? process.getuid?.()}`; }
  get job() { return `${this.domain}/dev.foreman`; }
  async #run(args: string[]) {
    return promisify(execFile)(this.options.launchctl ?? '/bin/launchctl', args, { timeout: 10000 });
  }
  async inspect() {
    let installed = false, active = false, own = false;
    try { await access(join(this.home, 'Library/LaunchAgents/dev.foreman.plist')); installed = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try {
      const { stdout } = await this.#run(['print', this.job]); active = true;
      own = Number(stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]) === process.pid;
    } catch (error) {
      // A nonzero print status means the job is not loaded. Spawn errors are real failures.
      if (typeof (error as { code?: unknown }).code !== 'number') throw error;
    }
    return { login_item: { installed, active }, own };
  }
  async change(enabled: boolean, node?: string) {
    const { login_item, own } = await this.inspect();
    if (enabled) {
      const path = await installLoginItem(node ? { ...this.options, node } : this.options);
      // The plist can be on the new Node while launchd still has the old job loaded.
      if (node) this.needsReload = true;
      if (node && own) return { login_item, stop: true, reload: path };
      if (node && login_item.active) await this.#run(['bootout', this.job]);
      if (node || !login_item.active) await this.#run(['bootstrap', this.domain, path]);
      this.needsReload = false;
      return { login_item: { installed: true, active: true }, stop: !own };
    }
    // bootout can kill this process immediately, so defer it until the response is flushed.
    if (!own && login_item.active) await this.#run(['bootout', this.job]);
    await uninstallLoginItem(this.home);
    return { login_item: { installed: false, active: false }, stop: own,
      ...(own ? { message: 'Foreman will stop now. Start it again with npm start.' } : {}) };
  }
  afterResponse(enabled: boolean, reload?: string, failed?: () => void) {
    if (reload) {
      const [cmd, args] = reloadCommand(this.job, this.domain, reload);
      const child = (this.options.spawnReload ?? spawn)(cmd, args, { detached: true, stdio: 'ignore' });
      child.once('error', () => console.error('Foreman could not reload its login item.'));
      child.once('close', code => { if (code !== 0) failed?.(); });
      child.unref();
      return;
    }
    setTimeout(() => {
      void (async () => {
        if (!enabled) await this.#run(['bootout', this.job]);
        (this.options.exit ?? (() => process.exit(0)))();
      })().catch(() => console.error('Foreman could not stop its login item. Start it again with npm start.'));
    }, 1000).unref();
  }
}
