import { lstat, mkdir, realpath, copyFile, constants } from 'node:fs/promises';
import { resolve, relative, join, dirname, isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { git, ignored } from './repositories.ts';
import { ForemanError } from './types.ts';
import type { Project } from './types.ts';
const run = promisify(execFile);
const absent = (error: any) => error.code === 'ENOENT';
export function sharePath(path: string) {
  if (!path || isAbsolute(path) || path.split(/[\\/]/).some(p => p === '..' || p === '.git') || path === '.') throw new ForemanError('Shared paths must stay inside the project folder.');
}
async function noLinks(root: string, path: string) {
  let current = root;
  for (const part of relative(root, path).split('/').filter(Boolean)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new ForemanError('Shared paths cannot pass through a symbolic link.'); }
    catch (error) { if (absent(error)) return; throw error; }
  }
}
/** Validate the entire request before copying; mixed folders are containers, never tracked inputs. */
export async function sharedEntries(project: Project): Promise<{ path: string; files: string[]; missing: boolean; directory: boolean }[]> {
  const root = resolve(project.repo, project.subdir); const result = [];
  for (const path of project.share ?? []) {
    sharePath(path); const source = resolve(root, path); await noLinks(root, source);
    let info;
    try { info = await lstat(source); } catch (error) { if (!absent(error)) throw error; }
    const files = info?.isDirectory() ? (await git(root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', path)).split('\0').filter(Boolean) : [];
    if (!await ignored(root, path) && !files.length) throw new ForemanError(`Only paths that git ignores can be shared: ${path}.`);
    if (info && !info.isDirectory() && !info.isFile()) throw new ForemanError(`Cannot share ${path}: use a regular file or folder.`);
    result.push({ path, files: info?.isFile() ? [path] : files, missing: !info, directory: Boolean(info?.isDirectory()) });
  }
  return result;
}
export async function shareFiles(project: Project, destination: string, event: (text: string) => Promise<void> = async () => {}) {
  if (!project.share?.length) return;
  const sourceRoot = await realpath(resolve(project.repo, project.subdir)); const targetRoot = await realpath(resolve(destination, project.subdir));
  if (sourceRoot === targetRoot) throw new ForemanError('Shared files need a separate task copy.');
  for (const entry of await sharedEntries(project)) {
    if (entry.missing) { await event(`Couldn't find ${entry.path} in your checkout to share.`); continue; }
    if (entry.directory) {
      const target = resolve(targetRoot, entry.path); await noLinks(targetRoot, target);
      await mkdir(target, { recursive: true });
    }
    for (const file of entry.files) {
      const source = resolve(sourceRoot, file), target = resolve(targetRoot, file);
      await noLinks(sourceRoot, source); await noLinks(targetRoot, target);
      try { await lstat(target); continue; } catch (error) { if (!absent(error)) throw error; }
      await mkdir(dirname(target), { recursive: true });
      try { await run('cp', ['-Rc', '-n', source, target]); }
      catch { await copyFile(source, target, constants.COPYFILE_EXCL).catch(error => { if (error.code !== 'EEXIST') throw error; }); }
    }
  }
}

export function mentionedWaits(text: string, project: string): string[] {
  const phrases = /\b(?:after|once|when)\s+(?:task\s+)?#?((?:[a-z0-9]+-\d{4}|\d{1,4}))\s+(?:lands|has landed|is merged|is done)\b|\bdepends on\s+(?:task\s+)?#?([a-z0-9]+-\d{4}|\d{1,4})\b/gi;
  return [...new Set(Array.from(text.matchAll(phrases), match => {
    const id = (match[1] || match[2]).toLowerCase();
    return id.includes('-') ? id : project.split('-')[0] + '-' + id.padStart(4, '0');
  }))];
}
