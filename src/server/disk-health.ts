import { execFile } from 'node:child_process';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { missing } from '../core/files.ts';
import type { Project } from '../core/types.ts';
import { directoryInside, measuredBytes } from '../worker/cleanup.ts';

const exec = promisify(execFile);
const dataLimits = { bytes: 200_000_000, files: 20_000 };
const settingsFiles = new Set(['foreman.json', 'models.json', 'secrets.json']);
const projectOutputs = ['node_modules', 'ios/Pods', 'ios/build', 'build', '.gradle', 'app/build',
  'android/build', 'android/.gradle', 'android/app/build'];

export async function* fileEntries(folder: string, signal?: AbortSignal): AsyncGenerator<string> {
  const directory = await opendir(folder).catch(error => { if (!missing(error)) throw error; });
  if (!directory) return;
  for await (const entry of directory) {
    signal?.throwIfAborted();
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* fileEntries(path, signal);
    else yield path;
  }
}

export async function dataFolderChecks(root: string, options: Partial<typeof dataLimits> = {}) {
  const { bytes: byteLimit, files: fileLimit } = { ...dataLimits, ...options };
  const items = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && ['projects', 'features'].includes(entry.name) || entry.isFile() && settingsFiles.has(entry.name)) continue;
    const path = join(root, entry.name);
    const row = { group: 'disk' as const, id: 'data-size-' + entry.name, title: 'Foreman data size' };
    try {
      let bytes = 0, files = 0;
      const entries = entry.isDirectory() ? fileEntries(path) : [path];
      for await (const file of entries) {
        const info = await lstat(file).catch(error => { if (!missing(error)) throw error; });
        if (!info || info.isDirectory()) continue;
        bytes += info.size;
        files++;
        if (bytes <= byteLimit && files <= fileLimit) continue;
        const limit = bytes > byteLimit ? `${byteLimit / 1e6} MB` : `${fileLimit.toLocaleString('en-US')} files`;
        items.push({ ...row, status: 'fail' as const, message: `${path} exceeds the ${limit} data limit. Move rebuildable output to Foreman’s cache and archive durable records you need to keep.` });
        break;
      }
    } catch {
      items.push({ ...row, status: 'warn' as const, message: `Foreman could not measure ${path}. Check its permissions and check disk space again.` });
    }
  }
  return items;
}

export async function timeMachineStatus(path: string, signal?: AbortSignal) {
  if (process.platform !== 'darwin') return;
  const { stdout } = await exec('/usr/bin/tmutil', ['isexcluded', path], { timeout: 5000, signal, env: { PATH: '/usr/bin:/bin' } }).catch(() => ({ stdout: '' }));
  if (stdout.startsWith('[Included]')) return 'included' as const;
  if (stdout.startsWith('[Excluded]')) return 'excluded' as const;
}

export function timeMachineAdvice(path: string) {
  return `In System Settings › General › Time Machine › Options, choose Add and select this exact folder: ${path}`;
}

export async function projectBackupChecks(project: Project, signal: AbortSignal) {
  const items: { group: 'disk'; id: string; title: string; status: 'warn'; message: string }[] = [];
  if (process.platform !== 'darwin') return items;
  const repo = await realpath(project.repo).catch(() => undefined);
  if (!repo) return items;
  const roots = new Set([repo, resolve(repo, project.subdir)]);
  const folders = new Set([...roots].flatMap(root => projectOutputs.map(folder => join(root, folder))));
  for (const path of folders) {
    signal.throwIfAborted();
    if (!await directoryInside(repo, path) || await timeMachineStatus(path, signal) !== 'included') continue;
    const bytes = await measuredBytes(path, true, signal).catch(() => undefined);
    if (bytes === undefined || bytes <= dataLimits.bytes) continue;
    items.push({
      group: 'disk' as const, id: 'project-backup-' + project.id + '-' + path, title: project.name + ' rebuildable files in Time Machine', status: 'warn' as const,
      message: `Time Machine includes ${(bytes / 1e6).toLocaleString('en-US', { maximumFractionDigits: 0 })} MB of rebuildable output. ${timeMachineAdvice(path)}`,
    });
  }
  return items;
}
