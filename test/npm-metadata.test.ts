import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchNpmMetadata, installedVersions } from '../src/worker/npm-metadata.ts';
import { readCapped, releaseNotes } from '../src/worker/npm-release-notes.ts';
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

const notePackage = '@scope/pkg@4.3.0';
const github = 'http://github.test';
const releasesPath = '/repos/owner/repo/releases?per_page=100';
const release = (tag_name: string, body = tag_name) => ({ tag_name, body, published_at: '2026-12-01' });

async function fetchNotes(t: TestContext, fixture: {
  changelog?: string; repository?: string | { url: string }; unreachable?: boolean;
  pages?: { releases?: object[]; body?: string; more?: boolean }[]; requested?: boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-npm-notes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const content = Buffer.from(fixture.changelog ?? '');
  const tar = Buffer.alloc(1024 + Math.ceil(content.length / 512) * 512);
  if (fixture.changelog !== undefined) {
    tar.write('package/CHANGELOG.md');
    tar.write(content.length.toString(8).padStart(11, '0'), 124);
    tar[156] = 48;
    content.copy(tar, 512);
  }
  const bytes = gzipSync(tar);
  const registry = 'http://registry.test/';
  const record = { name: '@scope/pkg', version: '4.3.0', repository: fixture.repository ?? { url: 'git+ssh://git@github.com/owner/repo.git' },
    dist: { tarball: registry + 'package.tgz', integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') } };
  const requests: string[] = [], githubHeaders: unknown[] = [];
  const agent = memoryAgent(createServer((req, res) => {
    if (req.headers.host === 'github.test') {
      githubHeaders.push(req.headers);
      const page = Number(new URL(req.url!, github).searchParams.get('page') ?? '1');
      const response = fixture.pages?.[page - 1];
      if (!response) { res.writeHead(404).end(); return; }
      if (response.more) res.setHeader('link', '<https://elsewhere.example/releases?page=2>; rel="next"');
      res.end(response.body ?? JSON.stringify(response.releases));
    } else if (req.url === '/package.tgz') res.end(bytes);
    else res.end(JSON.stringify({ versions: { '4.3.0': record } }));
  }));
  t.after(() => agent.destroy());
  const installedPath = 'node_modules/@scope/pkg';
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ packages: { [installedPath]: { version: '4.1.0' } } }));
  const spec = { packages: [notePackage], files: fixture.requested ? [notePackage + '/CHANGELOG.md'] : [] };
  const dir = join(root, 'npm-metadata');
  const http = httpFetch(agent);
  const options: NonNullable<Parameters<typeof fetchNpmMetadata>[2]> = { registry, github, installed: await installedVersions(spec.packages, root), fetch: (url, init) => {
    requests.push(url);
    assert.equal(init.redirect, 'error');
    if (fixture.unreachable && url.startsWith(github)) throw new Error('ENOTFOUND');
    return http(url, init);
  } };
  const result = await fetchNpmMetadata(dir, spec, options);
  assert.deepEqual(result.missing, []);
  const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
  assert.ok((await stat(join(dir, index.packages[notePackage]))).isFile());
  const entry = index.notes[notePackage];
  assert.equal(entry.installed, '4.1.0');
  assert.equal(entry.target, '4.3.0');
  if (entry.path) assert.equal((await stat(join(dir, entry.path))).mode & 0o777, 0o444);
  if (fixture.requested) {
    const path = index.files[notePackage + '/CHANGELOG.md'];
    if (fixture.changelog === undefined) assert.equal(path, undefined);
    else assert.equal(await readFile(join(dir, path), 'utf8'), fixture.changelog);
    const requestCount = requests.length;
    assert.equal((await fetchNpmMetadata(dir, spec, options)).reused, true);
    assert.equal(requests.length, requestCount);
  }
  return { entry, text: entry.path ? await readFile(join(dir, entry.path), 'utf8') : undefined, requests, githubHeaders };
}

for (const { label, changelog, coverage, versions, limitation, incomplete, expected } of [
  { label: 'both range boundaries', changelog: '## 4.4.0\nNewer\n## [v4.3.0]\nTarget\n### pkg@4.2.0\nEarlier\n## 4.1.0\nInstalled',
    coverage: 'range', versions: ['4.3.0', '4.2.0'], expected: '## [v4.3.0]\nTarget\n\n### pkg@4.2.0\nEarlier' },
  { label: 'a missing target', changelog: '## 4.2.0\nEarlier', coverage: 'partial', versions: ['4.2.0'], limitation: /no section for 4\.3\.0/ },
  { label: 'no version headings', changelog: '# Changelog\nEarlier', coverage: 'whole file', versions: [], limitation: /saved the start/ },
  { label: 'sections over the cap', changelog: '## 4.3.0\nTarget\n## 4.2.1\n' + 'x'.repeat(200 * 1024) + '\n## 4.2.0\nEarlier\n## 4.1.0\nInstalled',
    coverage: 'range', versions: ['4.3.0', '4.2.0'], incomplete: /left out 4\.2\.1/, expected: '## 4.3.0\nTarget\n\n## 4.2.0\nEarlier' },
]) {
  test(`uses the tarball changelog with ${label}`, async t => {
    const { entry, text, requests } = await fetchNotes(t, { changelog, requested: coverage === 'range' && !incomplete });
    assert.equal(entry.source, 'tarball');
    assert.equal(entry.path, 'notes/@scope/pkg.md');
    assert.equal(entry.coverage, coverage);
    assert.deepEqual(entry.versions, versions);
    if (limitation) assert.match(entry.limitation, limitation);
    else assert.equal(entry.limitation, undefined);
    if (incomplete) assert.match(entry.incomplete, incomplete);
    else assert.equal(entry.incomplete, undefined);
    assert.deepEqual(requests.map(url => new URL(url).pathname), ['/@scope%2fpkg', '/package.tgz']);
    assert.equal(text, expected ?? changelog);
  });
}

test('skips oversized changelog headings before looking for versions', async () => {
  const target = '1.2.0', section = `## ${target}\nTarget notes`;
  const changelog = Buffer.from('# 1.1.0 ' + '1.1.1-'.repeat(16_667) + '\nIgnored notes\n' + section + '\n## 1.0.0\nInstalled');
  const { entry, text } = await releaseNotes({ name: 'pkg', installed: '1.0.0', target, changelog,
    path: 'notes/pkg.md', repository: undefined, signal: new AbortController().signal });
  assert.ok('versions' in entry);
  assert.deepEqual(entry.versions, [target]);
  assert.equal(text, section);
});

test('marks target-only tarball notes partial without an older installed version', async () => {
  const target = '4.3.0', targetSection = '## 4.3.0\nTarget';
  const changelog = Buffer.from(targetSection + '\n## 4.2.0\nEarlier');
  for (const installed of [undefined, target, '4.4.0']) {
    const { entry, text } = await releaseNotes({ name: '@scope/pkg', installed, target, changelog,
      path: 'notes/@scope/pkg.md', repository: undefined, signal: new AbortController().signal });
    assert.ok('coverage' in entry);
    assert.equal(entry.coverage, 'partial', `installed: ${installed}`);
    assert.deepEqual(entry.versions, [target]);
    assert.equal(text, targetSection);
    assert.equal(entry.limitation, installed
      ? `installed version ${installed} is at or above the target. Saved only the ${target} section`
      : `installed version unknown; saved only the ${target} section`);
  }
});

test('uses only in-range published GitHub releases, including monorepo tags', async t => {
  const { entry, text, githubHeaders } = await fetchNotes(t, { requested: true, pages: [{ releases: [
    release('v4.4.0'), release('v4.3.0', 'Target notes'), release('v4.1.0'), release('@scope/pkg@4.2.0', 'Earlier notes'),
    { ...release('v4.2.1', 'Draft notes'), draft: true }, release('other@4.2.2'), release('v4.3.0-rc.1'),
  ] }] });
  assert.equal(entry.source, 'github');
  assert.deepEqual(entry.versions, ['4.3.0', '4.2.0']);
  assert.equal(entry.limitation, undefined);
  assert.equal(text, '## v4.3.0\n\n2026-12-01\n\nTarget notes\n\n## @scope/pkg@4.2.0\n\n2026-12-01\n\nEarlier notes');
  assert.deepEqual(githubHeaders, [{ accept: 'application/vnd.github+json', 'user-agent': 'Foreman', host: 'github.test', connection: 'close' }]);
});

test('keeps completed GitHub pages when the shared response budget runs out', async t => {
  const { entry, text, requests } = await fetchNotes(t, { repository: 'github:owner/repo', pages: [
    { releases: [release('pkg-v4.2.0', 'Earlier notes')], more: true },
    { body: ' '.repeat(2 * 1024 * 1024) },
  ] });
  assert.deepEqual(requests.slice(2), [github + releasesPath, github + releasesPath + '&page=2']);
  assert.deepEqual(entry.versions, ['4.2.0']);
  assert.equal(entry.incomplete, 'GitHub response over the 2 MB limit');
  assert.equal(entry.limitation, 'no GitHub release tagged for 4.3.0');
  assert.match(text!, /Earlier notes/);
});

for (const { label, repository, unreachable, reason } of [
  { label: 'unreachable GitHub', unreachable: true, reason: 'could not read GitHub release page 1' },
  { label: 'a non-GitHub repository', repository: 'https://gitlab.com/owner/repo.git', reason: 'repository is not on github.com' },
]) {
  test(`records unavailable notes for ${label} without failing npm metadata`, async t => {
    const { entry, requests, text } = await fetchNotes(t, { repository, unreachable, requested: true });
    assert.equal(entry.unavailable, reason);
    assert.equal(text, undefined);
    assert.deepEqual(requests.slice(2), unreachable ? [github + releasesPath] : []);
  });
}

test('the notes reader cancels a stalled body when the time limit expires', async () => {
  const controller = new AbortController();
  let cancelled = false;
  const response = new Response(new ReadableStream({
    pull() { controller.abort(); },
    cancel() { cancelled = true; },
  }));
  const body = await readCapped(response, 1024, controller.signal);
  assert.equal(body.timedOut, true);
  assert.equal(cancelled, true);
});
