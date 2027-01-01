import { mkdir, writeFile, rename, rm, readFile, lstat, realpath, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { ForemanError } from './types.ts';

export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

const locks = new Map<string, Promise<void>>();
const projectDataRoots = new Set<string>();
export const registerProjectData = (data: string) => projectDataRoots.add(join(data, 'projects'));
export const projectUnavailable = () => new ForemanError('This project is no longer on the board. Look in Settings under Removed projects.', 404, 'NOT_FOUND');
export const pathExists = (path: string) => lstat(path).then(() => true, error => { if (!missing(error)) throw error; return false; });

/** Shared across store instances in this process. Always lock before reading for an update. */
export async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(done => { release = done; });
  locks.set(key, current);
  await previous;
  try { return await work(); }
  finally { release(); if (locks.get(key) === current) locks.delete(key); }
}

export async function entries(path: string) { try { return await readdir(path, { withFileTypes: true }); } catch (error) { if (missing(error)) return []; throw error; } }
export async function removedFolders(data: string) {
  return (await entries(await safePath(data, 'removed-projects'))).flatMap(entry => {
    const match = entry.isDirectory() && /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d{4}-\d{2}-\d{2})$/.exec(entry.name);
    return match ? [{ folder: entry.name, id: match[1], date: match[2] }] : [];
  });
}

export async function atomicWrite(path: string, content: string | Uint8Array, beforeReplace?: (temporary: string) => Promise<void>): Promise<void> {
  const projects = [...projectDataRoots].find(dir => path.startsWith(dir + sep));
  const [id, file] = projects ? relative(projects, path).split(sep) : [], root = projects && file && join(projects, id);
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    if (root && await pathExists(join(root, 'project.md'))) {
      // Only create descendants so a concurrent move cannot recreate the project.
      const dirs: string[] = [];
      for (let dir = dirname(path); dir !== root && !await pathExists(dir); dir = dirname(dir)) dirs.unshift(dir);
      for (const dir of dirs) await mkdir(dir).catch(error => { if (error.code !== 'EEXIST') throw error; });
    } else {
      if (root) {
        const data = dirname(dirname(root)), settings = JSON.parse(await textFile(join(data, 'foreman.json'), '{"projects":[]}'));
        if (settings.projects.includes(id) || (await removedFolders(data)).some(row => row.id === id)) throw projectUnavailable();
      }
      await mkdir(dirname(path), { recursive: true });
    }
    await writeFile(temporary, content, { flag: 'wx' });
    if (beforeReplace) await beforeReplace(temporary);
    await rename(temporary, path);
  } catch (error) { throw root && missing(error) ? projectUnavailable() : error; }
  finally { await rm(temporary, { force: true }); }
}

export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
export function component(value: string, label = 'name'): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\/\\\x00-\x1f\x7f]/.test(value) || value.startsWith('.')) {
    throw new ForemanError(`Choose a valid ${label}.`);
  }
  return value;
}

/** Reject nested symlinks as well as lexical traversal. The data root itself may be user-selected. */
export async function safePath(root: string, ...parts: string[]): Promise<string> {
  return checkedPath(root, parts);
}

/** Only used for watched reads. Write paths still check every component. */
export class WatchedPaths {
  #prefixes = new Map<string, number>();

  path(root: string, ...parts: string[]): Promise<string> { return checkedPath(root, parts, this.#prefixes); }

  invalidate(path: string, root: string): void {
    if (path !== root && !this.#prefixes.has(path)) return;
    for (const key of this.#prefixes.keys()) if (key === path || key.startsWith(path + sep)) this.#prefixes.delete(key);
  }

  clear(): void { this.#prefixes.clear(); }
}

async function checkedPath(root: string, parts: string[], prefixes?: Map<string, number>): Promise<string> {
  const path = resolve(root, ...parts);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || resolve(root) === path && parts.length > 0) throw new ForemanError('Choose a path inside the data folder.');
  let current = root;
  const now = Date.now();
  let skipped: string | undefined;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (current !== path && (prefixes?.get(current) ?? 0) > now) { skipped = current; continue; }
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) throw new ForemanError('Symbolic links are not allowed inside the data folder.');
      if (info.isDirectory()) prefixes?.set(current, now + 30_000);
    } catch (error) { if (!missing(error)) throw error; }
  }
  // A watcher event may still be in transit. Verify the deepest skipped prefix before returning the path.
  if (skipped) {
    const actual = await realpath(skipped).catch(error => { if (!missing(error)) throw error; });
    if (actual !== skipped) return checkedPath(root, parts);
  }
  return path;
}

export async function textFile(path: string, fallback?: string): Promise<string> {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (missing(error)) { if (fallback !== undefined) return fallback; throw new ForemanError('That file could not be found.', 404, 'NOT_FOUND'); } throw error; }
}
export function json<T>(source: string, label: string): T {
  try { return JSON.parse(source); } catch { throw new ForemanError(`The ${label} file contains invalid JSON.`, 500, 'INVALID_FILE'); }
}
export function jsonLines<T>(source: string): T[] {
  const lines = source.split('\n'); const result: T[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try { result.push(JSON.parse(line)); }
    catch { if (i === lines.length - 1) break; throw new ForemanError('A history file contains an invalid JSON line.', 500, 'INVALID_FILE'); }
  }
  return result;
}
export function frontMatter(source: string): { header: Record<string, any>; body: string } {
  const match = (source.startsWith('---\r\n') ? source.replaceAll('\r\n', '\n') : source).match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) throw new ForemanError('The markdown file needs YAML front matter.', 500, 'INVALID_FILE');
  try {
    const header = parse(match[1], { maxAliasCount: 50 });
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error();
    return { header, body: match[2] };
  } catch { throw new ForemanError('The markdown file contains invalid YAML front matter.', 500, 'INVALID_FILE'); }
}
export function markdown(header: object, body: string): string {
  return `---\n${stringify(header, { lineWidth: 0 })}---\n${body}`;
}
const sections = [['request', 'Request'], ['plan', 'Plan'], ['result', 'Result'], ['owner_notes', 'Owner notes']] as const;
export function taskBody(task: { request: string; plan: string; result: string; owner_notes: string }): string {
  return '\n' + sections.map(([key, title]) => `## ${title}\n\n${task[key].replace(/^(\\*)## (Request|Plan|Result|Owner notes)[ \t]*$/gm, '\\$&')}`).join('\n\n') + '\n';
}
export function parseTaskBody(body: string): { request: string; plan: string; result: string; owner_notes: string } {
  const result = { request: '', plan: '', result: '', owner_notes: '' };
  const headings = [...body.matchAll(/^## (Request|Plan|Result|Owner notes)[ \t]*\n/gm)];
  for (const [index, heading] of headings.entries()) {
    const key = sections.find(([, title]) => title === heading[1])![0];
    let value = body.slice(heading.index! + heading[0].length, headings[index + 1]?.index ?? body.length);
    if (value.startsWith('\n')) value = value.slice(1);
    const suffix = index === headings.length - 1 ? '\n' : '\n\n';
    if (value.endsWith(suffix)) value = value.slice(0, -suffix.length);
    result[key] = value.replace(/^\\(\\*## (?:Request|Plan|Result|Owner notes)[ \t]*)$/gm, '$1');
  }
  return result;
}
