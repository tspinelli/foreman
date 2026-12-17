import { setTimeout as delay } from 'node:timers/promises';
import { withHeavy, weight } from '../worker/machine.ts';
import type { BuildRelease } from '../worker/build-queue.ts';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWrite, textFile } from '../core/files.ts';
import { ForemanError, type Agent, type ForemanStore } from '../core/index.ts';
import { runProcess, subscriptionEnvironment } from '../worker/runner.ts';

const packages = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const names = { claude: 'Claude', codex: 'Codex' };
const agents = ['claude', 'codex'] as const;
const day = 86400000;
const retryInterval = 15 * 60000;
const maintenanceTick = 60000;
type Row = { state: string; message: string; at: string; failed_since?: string; method?: string; path?: string; version?: string; latest?: string; previous?: string; rollback?: string; owner_command?: string; error?: string };
type History = { at: string; text: string };
type Options = { enabled: boolean; idle(recovering: boolean): Promise<boolean>; resume(): void; refresh(): Promise<unknown>; run?: typeof command; backoff?: readonly number[]; resolvePath?: (agent: Agent) => Promise<string> };
async function command(file: string, args: string[], cwd = tmpdir(), slot?: BuildRelease): Promise<string> {
  let stdout = '';
  const result = await runProcess(file, args, {
    cwd, slot, background: Boolean(slot) && weight('maintenance').background, signal: AbortSignal.timeout(120000),
    env: { ...subscriptionEnvironment(), NONINTERACTIVE: '1', SUDO_ASKPASS: '/usr/bin/false', HOMEBREW_SUDO_ASKPASS: '/usr/bin/false' },
    stdout: chunk => { stdout = (stdout + chunk).slice(-65536); },
  });
  if (result.exit || /password (?:is )?required|sudo:|EACCES|permission denied/i.test(result.output)) {
    throw new Error(result.output.trim().slice(-2000) || file + ' exited before finishing.');
  }
  return stdout.trim() || result.output.trim();
}
function version(output: string) {
  const match = output.match(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/);
  if (!match) throw new Error('Could not read the CLI version.');
  return match[0];
}
export class CliUpdates {
  store: ForemanStore;
  options: Options;
  rows: Partial<Record<Agent, Row>> = {};
  history: History[] = [];
  timer?: ReturnType<typeof setInterval>;
  #controller = new AbortController();
  queue: Promise<unknown> = Promise.resolve();
  constructor(store: ForemanStore, options: Options) { this.store = store; this.options = options; }
  view() { return { enabled: this.options.enabled, agents: this.rows }; }
  start() {
    if (!this.options.enabled) return;
    this.#controller = new AbortController();
    const tick = () => { void this.check(false).catch(error => this.store.changes.emit('warning', error.message)); };
    tick(); this.timer = setInterval(tick, maintenanceTick); this.timer.unref();
  }
  stop() { this.#controller.abort(); clearInterval(this.timer); }
  async save() {
    await atomicWrite(await this.store.path('cli-updates.json'), JSON.stringify({ agents: this.rows, history: this.history }, null, 2));
    this.store.changes.emit('change', { path: join(this.store.root, 'cli-updates.json') });
  }
  check(force = true, test?: Agent, install?: Agent) {
    const next = this.queue.then(async () => {
      if (!this.options.enabled) return this.view();
      const saved = JSON.parse(await textFile(await this.store.path('cli-updates.json'), '{}'));
      this.rows = saved.agents ?? {}; this.history = saved.history ?? [];
      for (const agent of agents) {
        const row = this.rows[agent];
        if (row?.state === 'testing') {
          row.failed_since ??= row.at;
          row.state = 'failed'; row.message = names[agent] + ' upgrade check was interrupted. Foreman will test again when idle.';
          await this.store.pauseChat(agent, { kind: 'upgrade', until: 8640000000000000 });
          await this.save();
        }
      }
      const due = agents.filter(agent => {
        const row = this.rows[agent];
        if (install) return agent === install && row?.state === 'available';
        if (test) return agent === test && row?.state === 'failed';
        if (row?.state === 'needs-owner' && row.previous) return force;
        if (row?.state === 'failed') return Date.now() - Date.parse(row.at) >= retryInterval;
        return force || !row || row.state === 'queued' || Date.now() - Date.parse(row.at) >= (row.state === 'waiting' ? retryInterval : day);
      });
      if (!due.length) return this.view();
      const recovering = due.filter(agent => this.rows[agent]?.state === 'failed');
      const requested = due.filter(agent => {
        const row = this.rows[agent];
        return row?.state === 'failed' || test || install || row?.state === 'queued' || (row?.state === 'needs-owner' && row.previous);
      });
      for (const agent of due) if (!requested.includes(agent)) await this.update(agent);
      if (!requested.length) return this.view();
      return withHeavy(this.store, 'maintenance', 'agent CLI maintenance', this.#controller.signal, async slot => {
        if (!await this.options.idle(recovering.length > 0)) {
          if (test) throw new ForemanError('Wait until running work finishes, then test again.', 409);
          if (requested.length === recovering.length) return this.view();
          for (const agent of requested) {
            const row = this.rows[agent]!;
            if (row.state === 'failed') continue;
            if (row.state === 'needs-owner') {
              row.message = 'Wait until running work finishes, then check again.';
              continue;
            }
            row.state = 'queued'; row.message = 'Update requested. Waiting for running work to finish.';
          }
          await this.save(); return this.view();
        }
        try {
          for (const agent of recovering.length ? recovering : requested) {
            if (this.rows[agent]?.state === 'failed') await this.verify(agent, this.rows[agent]!, false, slot);
            else await this.update(agent, slot);
          }
          return this.view();
        } finally { this.options.resume(); }
      });
    });
    this.queue = next.catch(() => {}); return next;
  }
  async clearUpgradePause(agent: Agent) {
    for (const task of await this.store.listTasks()) {
      if (task.worker?.pause?.kind !== 'upgrade' || task.worker.pause.agent !== agent) continue;
      await this.store.updateTask(task.id, current => {
        if (current.worker?.pause?.kind === 'upgrade' && current.worker.pause.agent === agent) delete current.worker.pause;
        return current;
      });
    }
    if ((await this.store.chatPauses())[agent]?.kind === 'upgrade') await this.store.pauseChat(agent, { kind: 'upgrade', until: Date.now() });
  }
  async update(agent: Agent, slot?: BuildRelease) {
    const run = this.options.run ?? ((file, args, cwd) => command(file, args, cwd, slot));
    const prior = this.rows[agent];
    const row: Row = { at: new Date().toISOString(), state: 'current', message: 'Up to date.' };
    this.rows[agent] = row;
    let action: string[] = [], probe = agent + ' --version';
    try {
      row.path = this.options.resolvePath ? await this.options.resolvePath(agent) : await realpath(await command('/usr/bin/which', [agent]));
      row.version = version(await run(agent, ['--version']));
      if (slot && prior?.owner_command && prior.version && prior.version !== row.version) {
        Object.assign(row, { previous: prior.version, latest: row.version, method: prior.method, rollback: prior.rollback });
        await this.verify(agent, row, true, slot); return;
      }
      if (prior?.owner_command && prior.previous && prior.version === row.version) {
        this.rows[agent] = { ...prior, state: 'needs-owner', message: 'Run the owner command in Terminal, then check again.', at: row.at };
        await this.save(); return;
      }
      const pin = 'npm install -g ' + packages[agent] + '@' + row.version;
      if (/\/(Cellar|Caskroom)\//.test(row.path)) {
        row.method = 'Homebrew';
        const name = agent === 'claude' ? 'claude-code' : agent;
        const kind = row.path.includes('/Caskroom/') ? '--cask' : '--formula';
        probe = 'brew outdated --greedy --json=v2 ' + kind + ' ' + name;
        const outdated = JSON.parse(await run('brew', ['outdated', '--greedy', '--json=v2', kind, name]));
        const entry = [...outdated.formulae, ...outdated.casks].find(item => item.name === name);
        row.latest = entry ? version(entry.current_version) : row.version;
        action = ['brew', 'upgrade', kind, name];
        row.rollback = 'brew uninstall ' + kind + ' ' + name + ' && ' + pin;
      } else if (row.path.includes('/lib/node_modules/')) {
        row.method = 'npm';
        probe = 'npm view ' + packages[agent] + ' version';
        row.latest = version(await run('npm', ['view', packages[agent], 'version']));
        action = ['npm', 'install', '-g', packages[agent] + '@' + row.latest];
        row.rollback = pin;
      } else if (agent === 'claude' && ['/.local/share/claude/', '/.claude/local/'].some(dir => row.path!.startsWith(homedir() + dir))) {
        row.latest = version(await run('npm', ['view', packages[agent], 'version']));
        row.method = 'Claude installer'; action = ['claude', 'update']; row.rollback = 'claude install ' + row.version;
      } else {
        row.method = 'Unknown installation'; row.state = 'needs-owner'; row.message = 'Check the installation in Terminal to identify its updater.';
        row.owner_command = 'type -a ' + agent;
      }
      if (action.length && (!row.latest || row.latest.localeCompare(row.version, 'en', { numeric: true }) > 0)) {
        if (!slot || prior?.latest !== row.latest) {
          row.state = 'available'; row.message = names[agent] + ' CLI ' + row.latest + ' is available (you have ' + row.version + ')';
          await this.save(); return;
        }
        const pause = (await this.store.chatPauses())[agent];
        if (pause && pause.until > Date.now()) {
          row.state = 'queued'; row.message = 'Waiting for the current provider pause to end.'; await this.save(); return;
        }
        row.previous = row.version;
        // Leave enough information to recover if Foreman stops during installation.
        row.state = 'testing'; row.message = 'Installing the update and checking subscription access.';
        await this.save();
        await this.store.pauseChat(agent, { kind: 'upgrade', until: 8640000000000000 });
        await run(action[0], action.slice(1));
        await this.verify(agent, row, true, slot);
        return;
      }
    } catch (error: any) {
      row.error = error.message;
      if (row.previous && row.state === 'testing') {
        const current = await run(agent, ['--version']).then(version).catch(() => undefined);
        if (current !== row.previous) {
          row.state = 'failed'; row.message = names[agent] + ' upgrade did not finish cleanly. Foreman will test again when idle.';
          row.owner_command = action.join(' '); this.history.push({ at: row.at, text: row.message });
          await this.save(); return;
        }
        await this.clearUpgradePause(agent);
      }
      row.state = 'needs-owner'; row.message = 'Check the error and run the command in Terminal, then check again.';
      row.owner_command = action.join(' ') || probe;
    }
    if (!row.owner_command) delete row.rollback;
    await this.save();
  }
  async verify(agent: Agent, row: Row, justUpdated: boolean, slot: BuildRelease) {
    if (justUpdated && row.state !== 'testing') {
      row.state = 'testing'; row.message = 'Checking subscription access after the update.';
      await this.store.pauseChat(agent, { kind: 'upgrade', until: 8640000000000000 });
      await this.save();
    }
    const run = this.options.run ?? ((file, args, cwd) => command(file, args, cwd, slot));
    const attempts = justUpdated ? [0, ...(this.options.backoff ?? [30000, 90000])] : [0];
    if (row.state === 'failed') row.failed_since ??= row.at;
    for (const wait of attempts) {
      if (wait) await delay(wait, undefined, { signal: this.#controller.signal });
      row.at = new Date().toISOString();
      try {
        row.version = version(await run(agent, ['--version']));
        if (justUpdated && row.version === row.previous && !row.latest) {
          row.latest = row.version; row.state = 'current'; row.message = 'Up to date.'; delete row.rollback;
          await this.clearUpgradePause(agent); await this.save(); return;
        }
        if (justUpdated && row.latest && row.version === row.previous) throw new Error('The active CLI still reports the previous version.');
        if (justUpdated) row.latest = row.version;
        const dir = await mkdtemp(join(tmpdir(), 'foreman-cli-'));
        try {
          const login = await run(agent, agent === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'], dir);
          const subscribed = agent === 'claude' ? JSON.parse(login).authMethod === 'claude.ai' : /logged in using chatgpt/i.test(login);
          if (!subscribed) throw new Error('Sign in to ' + names[agent] + ' with your subscription, then test again.');
          const reply = await run(agent, agent === 'claude' ? ['-p', 'Reply with OK', '--max-turns', '1'] : ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply with OK'], dir);
          if (!/^OK[.!]?$/i.test(reply.trim())) throw new Error('The subscription check did not return OK.');
        } finally { await rm(dir, { recursive: true, force: true }); }
        delete row.error;
        break;
      } catch (error: any) {
        row.error = error.message;
        this.history.push({ at: row.at, text: names[agent] + ' upgrade check failed. ' + row.error });
        await this.save();
      }
    }
    if (row.error) {
      row.state = 'failed'; row.failed_since ??= row.at;
      row.message = names[agent] + ' failed its check after an upgrade. Foreman will test again when idle.';
      await this.store.pauseChat(agent, { kind: 'upgrade', until: 8640000000000000 });
      await this.save(); return;
    }
    row.state = 'passed'; delete row.failed_since; delete row.rollback; delete row.owner_command;
    row.message = justUpdated ? names[agent] + ' CLI upgraded ' + row.previous + ' → ' + row.version + '.' : names[agent] + ' CLI passed its check. New runs can start.';
    await this.clearUpgradePause(agent);
    this.history.push({ at: new Date().toISOString(), text: row.message });
    await this.save();
    try {
      const catalog = await this.options.refresh();
      if (!(catalog && typeof catalog === 'object' && 'stale' in catalog && catalog.stale)) return;
    } catch { /* Keep the verified CLI available if catalog discovery fails. */ }
    row.message += ' The model list could not fully refresh. Choose Check for new models in Settings.';
    await this.save();
  }
}
