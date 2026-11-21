import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { npmSpec } from '../core/validation.ts';
import type { Task } from '../core/types.ts';

type Options = { registry?: string; signal?: AbortSignal; fetch?: (url: string, init: { signal?: AbortSignal; redirect: 'error' }) => Promise<Response> };
const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'os', 'cpu', 'libc', 'engines', 'bin'];

function tarFiles(tar: Buffer, wanted: Set<string>) {
  const files = new Map<string, Buffer>();
  for (let pos = 0; pos + 512 <= tar.length;) {
    const header = tar.subarray(pos, pos + 512);
    if (!header[0]) break;
    const field = (start: number, end: number) => header.toString('utf8', start, end).split('\0')[0];
    const name = [field(345, 500), field(0, 100)].filter(Boolean).join('/');
    const sizeText = field(124, 136).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error('Invalid tar header');
    const size = parseInt(sizeText, 8);
    pos += 512;
    if (pos + size > tar.length) throw new Error('Incomplete tar file');
    if (wanted.has(name) && (header[156] === 0 || header[156] === 48)) files.set(name, tar.subarray(pos, pos + size));
    pos += Math.ceil(size / 512) * 512;
  }
  return files;
}

export async function fetchNpmMetadata(dir: string, spec: NonNullable<Task['npm']>, options: Options = {}) {
  if (!npmSpec(spec)) throw new Error('Invalid npm metadata request');
  const registry = options.registry || process.env.npm_config_registry || 'https://registry.npmjs.org/';
  const key = createHash('sha256').update(JSON.stringify({ packages: spec.packages, files: spec.files ?? [] })).digest('hex');
  const packages = Object.fromEntries(spec.packages.map(id => [id, 'records/' + id.replace('/', '+') + '.json']));
  const files = Object.fromEntries((spec.files ?? []).map(id => [id, 'files/' + id]));
  const entries = Object.entries({ ...packages, ...files });
  async function unreadable(root: string) {
    const missing: string[] = [];
    for (const [id, path] of entries) {
      try {
        const target = join(root, path);
        if (!(await stat(target)).isFile()) throw new Error('Missing file');
        await access(target, constants.R_OK);
      } catch { missing.push(id); }
    }
    return missing;
  }
  try {
    const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
    if (index.key === key && index.registry === registry && entries.every(([id, path]) => (index.packages[id] ?? index.files[id]) === path) &&
        !(await unreadable(dir)).length) return { dir, missing: [], reused: true };
  } catch { /* An absent or incomplete artifact is prepared again. */ }
  await rm(dir, { recursive: true, force: true });
  const stage = await mkdtemp(dir + '-');
  const missing: string[] = [];
  async function get(url: string) {
    const target = new URL(url);
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password || target.origin !== new URL(registry).origin) throw new Error('Invalid registry URL');
    const response = await (options.fetch ?? fetch)(target.href, { signal: options.signal, redirect: 'error' });
    if (!response.ok) throw new Error('Registry request failed');
    return response;
  }
  async function save(path: string, data: string | Buffer) {
    const target = join(stage, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    await chmod(target, 0o444);
  }
  try {
    const packuments = new Map<string, any>();
    for (const [id, path] of Object.entries(packages)) {
      options.signal?.throwIfAborted();
      const split = id.lastIndexOf('@'), name = id.slice(0, split), version = id.slice(split + 1);
      const requested = Object.keys(files).filter(file => file.startsWith(id + '/'));
      let dist;
      try {
        if (!packuments.has(name)) {
          packuments.set(name, null);
          const response = await get(registry.replace(/\/?$/, '/') + name.replace('/', '%2f'));
          packuments.set(name, await response.json());
        }
        const record = packuments.get(name)?.versions?.[version];
        dist = record?.dist;
        if (record?.name !== name || record?.version !== version || typeof dist?.tarball !== 'string' || !dist.tarball ||
            typeof dist.integrity !== 'string' || !dist.integrity) throw new Error('Incomplete record');
        await save(path, JSON.stringify({ name, version, dist: { tarball: dist.tarball, integrity: dist.integrity, shasum: dist.shasum },
          ...Object.fromEntries(fields.filter(field => Object.hasOwn(record, field)).map(field => [field, record[field]])) }, null, 2));
      } catch { missing.push(id); continue; }
      if (!requested.length) continue;
      try {
        const bytes = Buffer.from(await (await get(dist.tarball)).arrayBuffer());
        const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
        if (!dist.integrity.split(/\s+/).includes(integrity)) throw new Error('Tarball integrity mismatch');
        const names = requested.map(file => 'package/' + file.slice(id.length + 1));
        const extracted = tarFiles(gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 }), new Set(names));
        for (const [i, file] of requested.entries()) {
          const data = extracted.get(names[i]);
          if (data) await save(files[file], data);
          else missing.push(file);
        }
      } catch { for (const file of requested) if (!missing.includes(file)) missing.push(file); }
    }
    options.signal?.throwIfAborted();
    if (!missing.length) {
      await save('index.json', JSON.stringify({ key, registry, fetched: new Date().toISOString(), packages, files }, null, 2));
      await access(join(stage, 'index.json'), constants.R_OK);
      missing.push(...await unreadable(stage));
      if (!missing.length) await rename(stage, dir);
    }
    return { dir, missing, reused: false };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
