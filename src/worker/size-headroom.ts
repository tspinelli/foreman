import { readFile, stat } from 'node:fs/promises';
import { safePath } from '../core/files.ts';

export function byteCeilings(source: string) {
  const table = source.match(/\bconst byteLimits\b[^=]*=\s*\{([^}]*)\}/)?.[1] ?? '';
  return Array.from(table.matchAll(/^\s*['"]([\w./-]+)['"]:\s*(\d+),?\s*$/gm), ([, file, limit]) => ({ file, ceiling: Number(limit) }));
}

export async function sizeHeadroom(root: string) {
  const source = await safePath(root, 'test/file-size.test.ts').then(path => readFile(path, 'utf8')).catch(() => '');
  const entries: string[] = [];
  for (const { file, ceiling } of byteCeilings(source)) {
    const info = await safePath(root, file).then(path => stat(path)).catch(() => undefined);
    if (info?.isFile()) entries.push(`${file}: ${(ceiling - info.size).toLocaleString('en-US')} bytes left`);
  }
  return entries.length ? 'Room left under file size ceilings: ' + entries.join(', ') + '.' : '';
}
