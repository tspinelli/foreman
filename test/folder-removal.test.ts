import assert from 'node:assert/strict';
import fs from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForemanStore, type Project } from '../src/core/index.ts';
import { erase } from '../src/worker/cleanup.ts';
import { clearPrepared } from '../src/worker/preparation.ts';

test('cleanup and preparation retry late files and report persistent deletion failures', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-folder-removal-')));
  let lateFile = '', writesLeft = 0;
  t.after(() => {
    writesLeft = 0;
    return rm(root, { recursive: true, force: true });
  });
  // Install the hook before store setup can load Node’s recursive remover.
  const unlink = fs.unlink;
  t.mock.method(fs, 'unlink', (path: fs.PathLike, callback: fs.NoParamCallback) => {
    unlink(path, error => {
      if (error || String(path) !== lateFile || writesLeft === 0) return callback(error);
      writesLeft--;
      // Recreate the file after unlink and before Node attempts to remove its parent.
      fs.writeFile(lateFile, '', callback);
    });
  });

  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  t.after(() => store.close());
  const project: Project = { id: 'trial', name: 'Trial', repo: root, subdir: '', setup: '', checks: [], agent: 'codex', rules: '' };
  const cleanup = join(root, 'cleanup');
  const prepared = await store.path('cache', 'prepared', project.id);

  for (const [folder, remove] of [
    [cleanup, () => erase(root, cleanup)],
    [prepared, () => clearPrepared(store, project)],
  ] as const) {
    lateFile = join(folder, '.DS_Store');
    await mkdir(folder, { recursive: true });
    await writeFile(lateFile, '');
    writesLeft = 1;
    await remove();
    assert.equal(writesLeft, 0);
    await assert.rejects(lstat(folder), { code: 'ENOENT' });
  }

  lateFile = join(cleanup, '.DS_Store');
  await mkdir(cleanup);
  await writeFile(lateFile, '');
  writesLeft = 7;
  await assert.rejects(erase(root, cleanup), { code: 'ENOTEMPTY' });
  assert.equal(writesLeft, 1);
});
