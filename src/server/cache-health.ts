import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, missing, textFile } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { providerNoticeDestinations } from '../core/settings.ts';
import type { Telegram } from '../integrations/telegram.ts';
import { machineProcesses, type ProcessReading } from '../worker/machine-processes.ts';
import { measuredBytes } from '../worker/cleanup.ts';
import { fileEntries, timeMachineAdvice, timeMachineStatus } from './disk-health.ts';

const minute = 60_000, hour = 60 * minute, day = 24 * hour, byteLimit = 25_000_000_000;

export class CacheHealth {
  processes?: ProcessReading[];
  files?: number;
  bytes?: number;
  backup?: 'included' | 'excluded';
  indexing?: boolean;
  cleanupError?: string;
  warning?: string;
  #timer?: ReturnType<typeof setInterval>;
  #controller = new AbortController();
  #inventoryAt = -Infinity;
  #inventoryPending = false;
  #inventoryDirty = false;
  #active = '';
  #sent?: Map<string, number>;
  #pruned = () => { this.#inventoryDirty = true; };

  #store: ForemanStore;
  #telegram: Telegram;
  #changed: () => void;
  #cleanupFailure: () => Promise<string | undefined>;

  constructor(store: ForemanStore, telegram: Telegram, changed: () => void, cleanupFailure: () => Promise<string | undefined>) {
    this.#store = store;
    this.#telegram = telegram;
    this.#changed = changed;
    this.#cleanupFailure = cleanupFailure;
  }

  start() {
    if (process.platform !== 'darwin' || this.#timer) return;
    this.#controller = new AbortController();
    this.#store.changes.on('cache-pruned', this.#pruned);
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
    this.#store.changes.off('cache-pruned', this.#pruned);
  }

  get report() {
    return { path: this.#store.cacheRoot, processes: this.processes, files: this.files, bytes: this.bytes, byteLimit,
      backup: this.backup, warning: this.warning, cleanupError: this.cleanupError };
  }

  get notices() {
    return this.warning ? [{ kind: 'machine', text: this.warning, href: '/machine' }] : [];
  }

  async #inventory() {
    this.#inventoryPending = true;
    this.#inventoryAt = Date.now();
    this.#inventoryDirty = false;
    try {
      const path = await this.#store.path('cache');
      if (!await lstat(path, { throwIfNoEntry: false })) {
        this.files = this.bytes = 0;
        this.backup = this.indexing = undefined;
        return;
      }
      const signal = this.#controller.signal;
      const markerPath = join(path, '.metadata_never_index');
      const [backup, marker] = await Promise.all([
        timeMachineStatus(path, signal),
        lstat(markerPath).then(info => !info.isFile(), error => missing(error) ? true : undefined),
      ]);
      this.backup = backup;
      this.indexing = marker;
      const count = async () => {
        let files = 0;
        for await (const file of fileEntries(path, signal)) if (file !== markerPath) files++;
        this.files = files;
      };
      await Promise.allSettled([
        measuredBytes(path, true, signal).then(bytes => { this.bytes = bytes; }),
        count(),
      ]);
    } finally { this.#inventoryPending = false; }
  }

  async #sample() {
    const interval = this.#inventoryDirty ? 10 * minute : hour;
    if (!this.#inventoryPending && Date.now() - this.#inventoryAt >= interval) void this.#inventory().catch(() => {});
    this.processes = (await machineProcesses().catch(() => undefined))?.services;
    if (!this.#timer) return;
    const now = Date.now();
    const active = new Map<string, string>();
    const path = this.#store.cacheRoot;
    if (this.backup === 'included' && (!this.#inventoryPending || this.files !== undefined)) {
      const estimated = this.files?.toLocaleString('en-US', { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 1 });
      const contents = estimated !== undefined ? `${estimated} files in ${path}` : `the cache in ${path}`;
      active.set('backup', `Time Machine is backing up ${contents}. ${timeMachineAdvice(path)}`);
    }
    if (this.indexing) active.set('indexing', `Spotlight can index Foreman’s cache at ${path}. Restart Foreman to restore its .metadata_never_index file, or use FOREMAN_CACHE to select a writable cache folder.`);
    if (this.bytes !== undefined && this.bytes > byteLimit) active.set('bytes', `Foreman’s cache is using ${(this.bytes / 1e9).toFixed(1)} GB. Its warning limit is ${byteLimit / 1e9} GB. Open Machine to see what cleanup kept and use Clean up now in the project’s storage settings if needed.`);
    this.cleanupError = await this.#cleanupFailure();
    if (!this.#timer) return;
    if (this.cleanupError) active.set('cleanup', 'Foreman could not finish cleaning up. Open Settings, then Health check and Disk space, for the error and the project storage controls.');
    this.warning = active.size ? [...active.values()].join(' ') : undefined;
    const activeKey = [...active.keys()].join(',');
    if (activeKey !== this.#active) {
      this.#active = activeKey;
      this.#changed();
    }
    if (!active.size || !this.#timer) return;
    const destinations = await providerNoticeDestinations(this.#store);
    if (!destinations.size) return;
    const history = await this.#store.path('cache-warnings.json');
    this.#sent ??= new Map<string, number>(Object.entries(await textFile(history, '{}').then(source => JSON.parse(source) as Record<string, number>).catch(() => ({}))));
    const sentAt = this.#sent;
    for (const [key, at] of sentAt) if (now - at >= day) sentAt.delete(key);
    for (const [destination, project] of destinations) {
      if (!this.#timer) break;
      const unsent = [...active].filter(([kind]) => !sentAt.has(destination + ':' + kind));
      if (!unsent.length) continue;
      const sent = await this.#telegram.sendForemanNotice(project, unsent.map(([, message]) => message).join('\n\n')).catch(() => false);
      if (sent) {
        for (const [kind] of unsent) sentAt.set(destination + ':' + kind, Date.now());
        await atomicWrite(history, JSON.stringify(Object.fromEntries(sentAt))).catch(error => this.#store.changes.emit('warning', (error as Error).message));
      }
    }
  }
}
