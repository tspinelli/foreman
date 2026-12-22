import { lstat, mkdir, open, realpath, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { missing, safePath } from './files.ts';

export const macCacheRoot = () => join(homedir(), 'Library', 'Caches', 'Foreman');
const durableRecords = ['job-costs.json', 'machine-readings.jsonl', 'machine-samples.jsonl', 'scheduler-decisions.jsonl'];
const exists = (path: string) => lstat(path).then(() => true, error => { if (missing(error)) return false; throw error; });
const contains = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};

async function moveRecord(from: string, to: string) {
  if (!await exists(from)) return;
  if (await exists(to)) throw new Error(`Both locations contain ${basename(from)}.`);
  await rename(from, to);
}

/** Put rebuildable artifacts and large generated output under the cache root. Keep durable records small and in the data root. */
export async function openCache(data: string, location?: string): Promise<{ root: string; warning?: string }> {
  const legacy = join(data, 'cache');
  let destination = location ? resolve(location) : legacy;
  let warning: string | undefined;
  try {
    await safePath(data, 'cache');
    for (const name of durableRecords) await moveRecord(await safePath(data, 'cache', name), await safePath(data, name));
    const npm = await safePath(data, 'self-update-npm-cache');
    if (await exists(npm)) {
      await mkdir(legacy, { recursive: true });
      await moveRecord(npm, await safePath(data, 'cache', 'self-update-npm-cache'));
    }

    if (destination !== legacy) {
      if (contains(data, destination) || contains(destination, data)) throw new Error('Choose a cache folder separate from the data folder.');
      await mkdir(dirname(destination), { recursive: true });
      destination = join(await realpath(dirname(destination)), basename(destination));
      if (contains(data, destination) || contains(destination, data)) throw new Error('Choose a cache folder separate from the data folder.');
      if (await exists(destination) && !(await lstat(destination)).isDirectory()) throw new Error('The destination exists and is not a regular directory.');
      if (await exists(legacy)) await rename(legacy, destination).catch(error => {
        // A populated destination already contains the selected cache.
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
      });
      else await mkdir(destination, { recursive: true });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warning = `Foreman could not move its cache to ${destination}. It is using ${legacy}. ${reason} Choose an empty cache folder on the same volume, or fix the destination and restart Foreman.`;
    destination = legacy;
  }
  if (process.platform === 'darwin') {
    try {
      const root = await safePath(dirname(destination), basename(destination));
      await mkdir(root, { recursive: true });
      const marker = await open(join(root, '.metadata_never_index'), 'wx');
      await marker.close();
    } catch { /* Cache health can report a missing marker. */ }
  }
  return { root: destination, warning };
}
