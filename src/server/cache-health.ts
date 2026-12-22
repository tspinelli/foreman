import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { missing } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { machineProcesses, type ProcessReading } from '../worker/machine-processes.ts';
import { measuredBytes } from '../worker/cleanup.ts';
import { cacheByteLimit as byteLimit, type Alerts } from './alerts.ts';
import { fileEntries, timeMachineStatus } from './disk-health.ts';

const minute = 60_000, hour = 60 * minute;

export function cacheSizeWarningValue(bytes: number | undefined) {
  if (bytes === undefined) return;
  if (bytes >= 1e9) return (bytes / 1e9).toFixed(1) + ' GB';
  if (bytes >= 1e6) return (bytes / 1e6).toFixed(1) + ' MB';
  return (bytes / 1e3).toFixed(1) + ' KB';
}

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
  #pruned = () => { this.#inventoryDirty = true; };

  #store: ForemanStore;
  #alerts: Alerts;
  #cleanupFailure: () => Promise<string | undefined>;

  constructor(store: ForemanStore, alerts: Alerts, cleanupFailure: () => Promise<string | undefined>) {
    this.#store = store;
    this.#alerts = alerts;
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
    this.cleanupError = await this.#cleanupFailure();
    if (!this.#timer) return;
    const path = this.#store.cacheRoot, { backup, indexing, bytes, cleanupError } = this;
    const size = cacheSizeWarningValue(bytes);
    let backupText: string | undefined;
    if (backup === 'included' && (!this.#inventoryPending || this.files !== undefined)) {
      const estimated = this.files?.toLocaleString('en-US', { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 1 });
      const contents = estimated !== undefined ? `${estimated} files in ${path}` : `the cache in ${path}`;
      backupText = `Time Machine is backing up ${contents}.`;
    }
    const samples = [
      ['cache-backup', backupText ? 'Included in backups' : backup === 'excluded' ? 'Excluded from backups' : undefined, backupText],
      ['cache-indexing', indexing === undefined ? undefined : indexing ? 'Indexing allowed' : 'Indexing blocked',
        indexing ? `Spotlight can index Foreman’s cache at ${path}.` : undefined],
      ['cache-size', size,
        bytes !== undefined && bytes > byteLimit ? `Foreman’s cache is using ${size}. Its warning limit is ${byteLimit / 1e9} GB.` : undefined],
      ['cleanup-failed', cleanupError ?? 'No cleanup error recorded', cleanupError ? 'Foreman could not finish cleaning up.' : undefined],
    ] as const;
    this.warning = samples.flatMap(([id, , text]) => text ? [this.#alerts.message(id, text)] : []).join(' ') || undefined;
    await Promise.all(samples.map(([id, value, text]) => this.#alerts.report(id, { firing: !!text, value, text })));
  }
}
