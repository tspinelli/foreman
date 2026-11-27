import { execFile } from 'node:child_process';
import { mkdir, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ForemanStore } from '../core/store.ts';
import { providerNoticeDestinations } from '../core/settings.ts';
import type { Telegram } from '../integrations/telegram.ts';
import { machineProcesses, services, type ProcessReading } from '../worker/machine-processes.ts';

const exec = promisify(execFile);
const minute = 60_000, memoryLimit = 2 * 1024 ** 3, cpuLimit = 80;
const fileLimit = 500_000, warningDelay = 10 * minute;
type Episode = { since: number; last: number; sent: Set<string> };

async function countFiles(path: string, signal: AbortSignal): Promise<number> {
  let files = 0;
  const directory = await opendir(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!directory) return 0;
  for await (const entry of directory) {
    signal.throwIfAborted();
    if (entry.isDirectory()) files += await countFiles(join(path, entry.name), signal);
    else if (entry.isFile()) files++;
  }
  return files;
}

export class CacheHealth {
  processes?: ProcessReading[];
  files?: number;
  backup?: 'included' | 'excluded';
  warning?: string;
  #over = new Map<string, Episode>();
  #timer?: ReturnType<typeof setInterval>;
  #controller = new AbortController();
  #inventoryAt = -Infinity;
  #inventoryPending = false;
  #active = '';

  #store: ForemanStore;
  #telegram: Telegram;
  #changed: () => void;

  constructor(store: ForemanStore, telegram: Telegram, changed: () => void) {
    this.#store = store;
    this.#telegram = telegram;
    this.#changed = changed;
  }

  start() {
    if (process.platform !== 'darwin' || this.#timer) return;
    let pending = false;
    const sample = () => {
      if (pending) return;
      pending = true;
      void this.#sample().catch(() => {}).finally(() => { pending = false; });
    };
    this.#timer = setInterval(sample, minute).unref();
    sample();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#controller.abort();
  }

  get report() {
    return { processes: this.processes, files: this.files, backup: this.backup, warning: this.warning };
  }

  get notices() {
    return this.warning ? [{ kind: 'machine', text: this.warning, href: '/machine' }] : [];
  }

  async #inventory() {
    this.#inventoryPending = true;
    try {
      const path = await this.#store.path('cache');
      await mkdir(path, { recursive: true });
      const marker = await this.#store.path('cache', '.metadata_never_index');
      await open(marker, 'wx').then(file => file.close(), error => { if (error.code !== 'EEXIST') throw error; });
      const result = await exec('/usr/bin/tmutil', ['isexcluded', path], { timeout: 5000, env: { PATH: '/usr/bin:/bin' } }).catch(() => undefined);
      const status = result?.stdout.match(/^\[(Included|Excluded)\]/)?.[1];
      this.backup = status === 'Included' ? 'included' : status === 'Excluded' ? 'excluded' : undefined;
      this.files = await countFiles(path, this.#controller.signal);
      // A failed inventory clears the episode. Allow a successful scan to take its time.
      this.#record('cache', this.files >= fileLimit, Date.now(), Infinity);
    } catch { this.#over.delete('cache'); }
    finally {
      this.#inventoryAt = Date.now();
      this.#inventoryPending = false;
    }
  }

  #record(name: string, over: boolean, now: number, maxGap: number) {
    if (!over) { this.#over.delete(name); return; }
    const previous = this.#over.get(name);
    const episode: Episode = previous && now - previous.last <= maxGap ? previous : { since: now, last: now, sent: new Set() };
    this.#over.set(name, episode);
    episode.last = now;
    return episode;
  }

  async #sample() {
    if (!this.#inventoryPending && Date.now() - this.#inventoryAt >= warningDelay) void this.#inventory();
    this.processes = (await machineProcesses().catch(() => undefined))?.services;
    if (!this.#timer) return;
    const now = Date.now();
    const active = new Map<string, { episode: Episode; message: string }>();
    for (const name of Object.keys(services)) {
      const process = this.processes?.find(row => row.name === name);
      const episode = this.#record(name, !!process && (process.cpu >= cpuLimit || process.bytes >= memoryLimit), now, 2 * minute);
      if (!process || !episode || now - episode.since < warningDelay) continue;
      const usage = process.bytes >= memoryLimit ? `${(process.bytes / 1024 ** 3).toFixed(1)} GB of memory` : `${Math.round(process.cpu)}% of one CPU core`;
      const message = `${services[name as keyof typeof services]} has been busy for at least ten minutes and is using ${usage}.`;
      active.set(name, { episode, message });
    }
    const cache = this.#over.get('cache');
    if (cache && cache.last - cache.since >= warningDelay && this.files !== undefined) {
      active.set('cache', { episode: cache, message: 'Foreman’s cache has held at least 500,000 files for ten minutes. Open Machine to see the last cleanup and check whether the cache is shrinking.' });
    }
    const detail = this.files === undefined ? '' : ` Foreman’s cache contained ${this.files.toLocaleString('en-US')} files at the last count.`;
    const alerts = [...active.values()];
    this.warning = alerts.length ? alerts.map(alert => alert.message).join(' ') + detail : undefined;
    const activeKey = [...active.keys()].join(',');
    if (activeKey !== this.#active) {
      this.#active = activeKey;
      this.#changed();
    }
    if (!alerts.length) return;
    for (const [destination, project] of await providerNoticeDestinations(this.#store)) {
      if (!this.#timer) break;
      const unsent = alerts.filter(({ episode }) => !episode.sent.has(destination));
      if (!unsent.length) continue;
      const sent = await this.#telegram.sendProjectMessage(project, unsent.map(alert => alert.message).join(' ') + detail).catch(() => false);
      if (sent) for (const { episode } of unsent) episode.sent.add(destination);
    }
  }
}
