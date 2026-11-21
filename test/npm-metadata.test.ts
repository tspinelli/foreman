import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchNpmMetadata } from '../src/worker/npm-metadata.ts';
import { httpFetch, memoryAgent } from './http-fixture.ts';

test('ibird-0038 prepares all nine noxcturnal records and verified Expo metadata before coding', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-npm-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const platform = ['darwin-arm64', 'darwin-x64', 'linux-arm64-gnu', 'linux-arm64-musl', 'linux-x64-gnu', 'linux-x64-musl', 'win32-arm64-msvc', 'win32-x64-msvc'];
  const nox = ['noxcturnal', ...platform.map(p => '@noxcturnal/noxcturnal-' + p)].map(name => name + '@0.1.14');
  const packages = ['expo@58.0.26', 'expo-file-system@58.0.14', '@expo/cli@58.1.21', '@expo/metro-config@58.0.23', 'expo-modules-core@58.1.1', 'babel-preset-expo@58.0.26', ...nox];
  const file = 'expo@58.0.26/bundledNativeModules.json';
  const spec = { packages, files: [file] };
  const content = '{"expo-file-system":"~58.0.14"}';
  const tar = Buffer.alloc(2048);
  tar.write('package/bundledNativeModules.json');
  tar.write(content.length.toString(8).padStart(11, '0'), 124);
  tar.fill(32, 148, 156);
  tar[156] = 48;
  tar.write(tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  tar.write(content, 512);
  const bytes = gzipSync(tar);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const registry = 'http://registry.test/';
  let complete = false, corrupt = false, requests = 0;
  const fields = { dependencies: { 'expo-file-system': '~58.0.14' }, optionalDependencies: { noxcturnal: '0.1.14' },
    peerDependencies: { react: '*' }, peerDependenciesMeta: { react: { optional: true } }, os: ['linux'], cpu: ['arm64'], libc: ['musl'] };
  const agent = memoryAgent(createServer((req, res) => {
    requests++;
    if (req.url === '/expo.tgz') { res.end(bytes); return; }
    const name = decodeURIComponent(req.url!.slice(1));
    const id = packages.find(pkg => pkg.startsWith(name + '@'));
    if (!id || !complete && nox.includes(id)) { res.writeHead(404).end(); return; }
    const version = id.slice(name.length + 1);
    res.end(JSON.stringify({ versions: { [version]: { name, version, ...fields, dist: { tarball: registry + 'expo.tgz', integrity: corrupt ? 'sha512-wrong' : integrity } } } }));
  }));
  t.after(() => agent.destroy());
  const options = { registry, fetch: httpFetch(agent) };
  const dir = join(root, 'npm-metadata');
  assert.deepEqual((await fetchNpmMetadata(dir, spec, options)).missing, nox);
  await assert.rejects(stat(dir), { code: 'ENOENT' });

  complete = true;
  assert.deepEqual((await fetchNpmMetadata(dir, spec, options)).missing, []);
  const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
  assert.deepEqual(Object.keys(index.packages), packages);
  for (const [id, path] of Object.entries<string>(index.packages)) {
    const record = JSON.parse(await readFile(join(dir, path), 'utf8'));
    assert.deepEqual(record, { name: id.slice(0, id.lastIndexOf('@')), version: id.slice(id.lastIndexOf('@') + 1),
      dist: { tarball: registry + 'expo.tgz', integrity }, ...fields });
    assert.equal((await stat(join(dir, path))).mode & 0o777, 0o444);
  }
  assert.equal(await readFile(join(dir, index.files[file]), 'utf8'), content);
  for (const path of ['index.json', index.files[file]]) assert.equal((await stat(join(dir, path))).mode & 0o777, 0o444);
  requests = 0;
  assert.equal((await fetchNpmMetadata(dir, spec, options)).reused, true);
  assert.equal(requests, 0);

  corrupt = true;
  const bad = join(root, 'bad');
  assert.deepEqual((await fetchNpmMetadata(bad, spec, options)).missing, [file]);
  await assert.rejects(stat(bad), { code: 'ENOENT' });
});
