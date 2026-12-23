import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForemanStore } from '../src/core/store.ts';
import { dataFolderChecks } from '../src/server/disk-health.ts';

test('startup moves the cache by rename and leaves durable records with the data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-cache-move-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'records'), cache = join(root, 'cache'), legacy = join(data, 'cache');
  const marker = '.metadata_never_index', mac = process.platform === 'darwin';
  const original = await ForemanStore.open(data, { watch: false });
  original.close();
  if (mac) {
    assert.ok((await lstat(join(legacy, marker))).isFile());
    await rm(join(legacy, marker));
  }
  await mkdir(join(legacy, 'prepared'), { recursive: true });
  await writeFile(join(legacy, 'prepared', 'snapshot'), 'reusable');
  await writeFile(join(legacy, 'job-costs.json'), '[]');
  const inode = (await lstat(legacy)).ino;
  await writeFile(cache, 'existing destination');

  const fallback = await ForemanStore.open(data, { watch: false, cache });
  assert.equal(await fallback.path('cache'), join(fallback.root, 'cache'));
  assert.match(fallback.cacheWarning ?? '', /could not move/i);
  assert.equal(await readFile(cache, 'utf8'), 'existing destination');
  assert.equal((await lstat(legacy)).ino, inode);
  fallback.close();
  if (mac) {
    assert.ok((await lstat(join(legacy, marker))).isFile());
    await rm(join(legacy, marker));
  }

  await rm(cache);
  const moved = await ForemanStore.open(data, { watch: false, cache });
  t.after(() => moved.close());
  assert.equal(moved.cacheWarning, undefined);
  assert.equal((await lstat(moved.cacheRoot)).ino, inode);
  assert.equal(await readFile(await moved.path('cache', 'prepared', 'snapshot'), 'utf8'), 'reusable');
  assert.equal(await readFile(await moved.path('job-costs.json'), 'utf8'), '[]');
  if (mac) assert.ok((await lstat(join(moved.cacheRoot, marker))).isFile());
  await assert.rejects(lstat(legacy), { code: 'ENOENT' });
});

test('startup uses the chosen cache when both caches already contain files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-existing-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'records'), cache = join(root, 'cache'), legacy = join(data, 'cache');
  (await ForemanStore.open(data, { watch: false })).close();
  await mkdir(cache);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'snapshot'), 'trial copy');
  await writeFile(join(cache, 'snapshot'), 'prepared copy');

  const store = await ForemanStore.open(data, { watch: false, cache });
  store.close();
  assert.equal(store.cacheRoot, await realpath(cache));
  assert.equal(store.cacheWarning, undefined);
  assert.equal(await readFile(await store.path('cache', 'snapshot'), 'utf8'), 'prepared copy');
  assert.equal(await readFile(join(legacy, 'snapshot'), 'utf8'), 'trial copy');
});

test('data folder health fails at both limits and skips project records and directory symlinks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-data-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['projects', 'features', 'logs', 'many']) await mkdir(join(root, name));
  for (const folder of ['projects', 'features', 'logs']) {
    const file = join(root, folder, 'sample');
    await writeFile(file, '');
    await truncate(file, 200_000_001);
  }
  await symlink(join(root, 'logs'), join(root, 'linked'));
  for (const name of ['first', 'second', 'third']) await writeFile(join(root, 'many', name), '');

  const results = await dataFolderChecks(root, { files: 2 });
  assert.deepEqual(results.map(row => [row.id, row.status]).sort(), [['data-size-logs', 'warn'], ['data-size-many', 'warn']]);
  assert.match(results.find(row => row.id === 'data-size-logs')!.message, /200 MB/);
  assert.match(results.find(row => row.id === 'data-size-many')!.message, /2 files/);
});

test('a rebuildable Foreman cache inside the data folder is a warning with its path in Details', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-misplaced-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, 'cache');
  await mkdir(cache);
  await writeFile(join(cache, 'sample'), 'rebuildable');
  const [row] = await dataFolderChecks(root, { bytes: 5, cacheRoot: cache });
  assert.equal(row.status, 'warn');
  assert.equal(row.title, 'cache');
  assert.equal(row.detail, cache);
  assert.match(row.message, /rebuildable cache is inside its data folder/);
  assert.match(row.message, /on restart if the selected cache folder is empty/);
  assert.ok(!row.message.includes(cache));
  const [leftover] = await dataFolderChecks(root, { bytes: 5, cacheRoot: root + '-external-cache' });
  assert.match(leftover.message, /uses its separate cache now, so there is nothing to do/);
});
