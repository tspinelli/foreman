import { mkdir, writeFile, rename, rm, readFile, lstat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { ForemanError } from './types.ts';

const locks = new Map<string, Promise<void>>();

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

export async function atomicWrite(path: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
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
  const path = resolve(root, ...parts);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith('..' + sep) || resolve(root) === path && parts.length > 0) throw new ForemanError('Choose a path inside the data folder.');
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) throw new ForemanError('Symbolic links are not allowed inside the data folder.'); }
    catch (error) { if (!missing(error)) throw error; }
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
