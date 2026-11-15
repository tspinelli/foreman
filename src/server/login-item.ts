import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { installLoginItem, uninstallLoginItem } from '../../scripts/install-login-item.ts';

export type LoginItemOptions = Parameters<typeof installLoginItem>[0] & {
  launchctl?: string; uid?: number; exit?: () => void;
};

/** Only user LaunchAgents; the executable and filesystem roots are injectable for tests. */
export class LoginItem {
  readonly options: LoginItemOptions;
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
  async change(enabled: boolean) {
    const { login_item, own } = await this.inspect();
    if (enabled) {
      const path = await installLoginItem(this.options);
      if (!login_item.active) await this.#run(['bootstrap', this.domain, path]);
      return { login_item: { installed: true, active: true }, stop: !own };
    }
    // bootout can kill this process immediately, so defer it until the response is flushed.
    if (!own && login_item.active) await this.#run(['bootout', this.job]);
    await uninstallLoginItem(this.home);
    return { login_item: { installed: false, active: false }, stop: own,
      ...(own ? { message: 'Foreman will stop now. Start it again with npm start.' } : {}) };
  }
  afterResponse(enabled: boolean) {
    setTimeout(() => {
      void (async () => {
        if (!enabled) await this.#run(['bootout', this.job]);
        (this.options.exit ?? (() => process.exit(0)))();
      })().catch(() => console.error('Foreman could not stop its login item. Start it again with npm start.'));
    }, 1000).unref();
  }
}
