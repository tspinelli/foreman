import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite } from './files.ts';
import type { ForemanStore } from './store.ts';

const lifetime = 3 * 24 * 60 * 60 * 1000;
export interface BaseCheckLog { at: string; task: string; log: string }
interface BaseCheckEntry extends BaseCheckLog { problems: string[] }
const logFile = async (store: ForemanStore, entry: BaseCheckLog) =>
  join(dirname(await store.taskFile(entry.task)), 'runs', entry.log);

export const baseCheckKey = (inputs: unknown[]) => createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
const folder = (store: ForemanStore) => store.path('cache', 'base-checks');

export async function readBaseCheck(store: ForemanStore, key: string): Promise<BaseCheckEntry | undefined> {
  try {
    const entry: BaseCheckEntry & { logChanged: number } = JSON.parse(await readFile(join(await folder(store), key + '.json'), 'utf8'));
    if (!(Date.now() - Date.parse(entry.at) < lifetime)) return;
    if (!/^\d+\/[A-Za-z0-9._-]+\.log$/.test(entry.log)) return;
    const log = await stat(await logFile(store, entry));
    if (!log.isFile() || log.ctimeMs !== entry.logChanged) return;
    return entry;
  } catch { return; }
}

export async function saveBaseCheck(store: ForemanStore, key: string, entry: BaseCheckEntry) {
  try {
    const root = await folder(store);
    await mkdir(root, { recursive: true });
    const logChanged = (await stat(await logFile(store, entry))).ctimeMs;
    await atomicWrite(join(root, key + '.json'), JSON.stringify({ ...entry, logChanged }));
    for (const name of await readdir(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = join(root, name);
      if (Date.now() - (await stat(file)).mtimeMs >= lifetime) await rm(file, { force: true });
    }
  } catch { /* Cache storage is optional. */ }
}

export async function clearBaseChecks(store: ForemanStore) {
  await rm(await folder(store), { recursive: true, force: true });
}
