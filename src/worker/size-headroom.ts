import { readFile, stat } from 'node:fs/promises';
import { safePath } from '../core/files.ts';

export async function sizeHeadroom(root: string) {
  const source = await safePath(root, 'test/file-size.test.ts').then(path => readFile(path, 'utf8')).catch(() => '');
  const table = source.match(/\bconst byteLimits\b[^=]*=\s*\{([^}]*)\}/)?.[1];
  if (!table) return '';
  const entries: string[] = [];
  for (const [, file, ceiling] of table.matchAll(/^\s*['"]([\w./-]+)['"]:\s*(\d+),?\s*$/gm)) {
    const info = await safePath(root, file).then(path => stat(path)).catch(() => undefined);
    if (info?.isFile()) entries.push(`${file}: ${(Number(ceiling) - info.size).toLocaleString('en-US')} bytes left`);
  }
  return entries.length ? 'Room left under file size ceilings: ' + entries.join(', ') + '.' : '';
}
