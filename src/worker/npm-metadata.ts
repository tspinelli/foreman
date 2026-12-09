import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { npmSpec } from '../core/validation.ts';
import type { Task } from '../core/types.ts';
import { readCapped, releaseNotes, type NotesEntry } from './npm-release-notes.ts';

export { installedVersions } from './npm-release-notes.ts';

type Options = {
  registry?: string; signal?: AbortSignal; installed?: Record<string, string>; github?: string;
  fetch?: (url: string, init: { signal?: AbortSignal; redirect: 'error'; headers?: Record<string, string> }) => Promise<Response>;
};
const fields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'os', 'cpu', 'libc', 'engines', 'bin'];
const changelogs = ['package/CHANGELOG.md', 'package/changelog.md', 'package/Changelog.md'];

export function tarFiles(tar: Buffer, wanted: Set<string>) {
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

function verifiedTar(bytes: Buffer, integrity: string) {
  const expected = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  if (!integrity.split(/\s+/).includes(expected)) throw new Error('Tarball integrity mismatch');
  return gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
}

export async function fetchNpmMetadata(dir: string, spec: NonNullable<Task['npm']>, options: Options = {}) {
  if (!npmSpec(spec)) throw new Error('Invalid npm metadata request');
  const registry = options.registry || process.env.npm_config_registry || 'https://registry.npmjs.org/';
  const key = createHash('sha256').update(JSON.stringify({ packages: spec.packages, files: spec.files ?? [], notesVersion: 1 })).digest('hex');
  const packages = Object.fromEntries(spec.packages.map(id => [id, 'records/' + id.replace('/', '+') + '.json']));
  const requestedFiles = spec.files ?? [];
  const optionalChangelogs = new Set(spec.packages.map(id => id + '/CHANGELOG.md').filter(id => requestedFiles.includes(id)));
  const files = Object.fromEntries(requestedFiles.filter(id => !optionalChangelogs.has(id)).map(id => [id, 'files/' + id]));
  const ids = Object.keys(packages);
  const notePaths = Object.fromEntries(ids.map(id => {
    const name = id.slice(0, id.lastIndexOf('@'));
    return [id, 'notes/' + (ids.some(other => other !== id && other.startsWith(name + '@')) ? id : name) + '.md'];
  }));
  const entries = Object.entries({ ...packages, ...files });
  async function unreadable(root: string, paths = entries) {
    const missing: string[] = [];
    for (const [id, path] of paths) {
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
    const savedChangelogs = [...optionalChangelogs].filter(id => index.files[id] === 'files/' + id)
      .map(id => [id, 'files/' + id] as [string, string]);
    if (index.key === key && index.registry === registry && entries.every(([id, path]) => (index.packages[id] ?? index.files[id]) === path) &&
        ids.every(id => typeof index.notes?.[id]?.unavailable === 'string' || index.notes?.[id]?.path === notePaths[id]) &&
        !(await unreadable(dir, entries.concat(savedChangelogs, Object.entries(notePaths).filter(([id]) => index.notes[id].path)))).length)
      return { dir, missing: [], reused: true };
  } catch { /* An absent or incomplete artifact is prepared again. */ }
  await rm(dir, { recursive: true, force: true });
  const stage = await mkdtemp(dir + '-');
  const missing: string[] = [];
  const notes: Record<string, NotesEntry> = {};
  async function get(url: string, signal = options.signal) {
    const target = new URL(url);
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password || target.origin !== new URL(registry).origin) throw new Error('Invalid registry URL');
    const response = await (options.fetch ?? fetch)(target.href, { signal, redirect: 'error' });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error('Registry request failed');
    }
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
      let dist, repository: unknown, tar: Buffer | undefined;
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
        repository = record.repository;
      } catch { missing.push(id); continue; }
      if (requested.length) try {
        tar = verifiedTar(Buffer.from(await (await get(dist.tarball)).arrayBuffer()), dist.integrity);
        const names = requested.map(file => 'package/' + file.slice(id.length + 1));
        const extracted = tarFiles(tar, new Set(names));
        for (const [i, file] of requested.entries()) {
          const data = extracted.get(names[i]);
          if (data) await save(files[file], data);
          else missing.push(file);
        }
      } catch { for (const file of requested) if (!missing.includes(file)) missing.push(file); }
      const installed = options.installed?.[name];
      const timeout = AbortSignal.timeout(20_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        let changelog: Buffer | undefined, tarballProblem: string | undefined, tarballIncomplete = false;
        try {
          if (!tar) {
            const body = await readCapped(await get(dist.tarball, signal), 64 * 1024 * 1024, signal);
            if (body.timedOut) signal.throwIfAborted();
            if (body.over) {
              tarballProblem = 'package too large to check for CHANGELOG.md';
              tarballIncomplete = true;
            } else tar = verifiedTar(body.bytes, dist.integrity);
          }
          if (tar) {
            const extracted = tarFiles(tar, new Set(changelogs));
            changelog = changelogs.map(path => extracted.get(path)).find(data => data !== undefined);
            const exact = extracted.get(changelogs[0]), file = id + '/CHANGELOG.md';
            if (exact && optionalChangelogs.has(file)) {
              try {
                await save('files/' + file, exact);
                files[file] = 'files/' + file;
              } catch { /* Keep release notes available if saving the exact file fails. */ }
            }
          }
        } catch {
          tarballProblem = signal.aborted ? 'timed out checking the tarball for CHANGELOG.md' : 'could not verify or read CHANGELOG.md from the tarball';
          tarballIncomplete = signal.aborted;
        }
        const { text, entry } = await releaseNotes({ name, target: version, installed, path: notePaths[id], changelog, tarballProblem, tarballIncomplete,
          repository, github: options.github, fetch: options.fetch, signal });
        if (text !== undefined) await save(notePaths[id], text);
        notes[id] = entry;
      } catch {
        notes[id] = { installed: installed ?? null, target: version, unavailable: 'could not prepare or save release notes' };
      }
    }
    options.signal?.throwIfAborted();
    if (!missing.length) {
      await save('index.json', JSON.stringify({ key, registry, fetched: new Date().toISOString(), packages, files, notes }, null, 2));
      await access(join(stage, 'index.json'), constants.R_OK);
      missing.push(...await unreadable(stage));
      if (!missing.length) await rename(stage, dir);
    }
    return { dir, missing, reused: false };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
