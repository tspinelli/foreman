import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { findFolder } from '../src/core/repositories.ts';

test('dropped folders prefer the exact name in the usual development folders', async () => {
  // Runner-provided temp paths can contain foreman-worktrees or hidden directories, which findFolder skips.
  const home = await mkdtemp('/private/tmp/foreman-find-folder-');
  const previousHome = process.env.HOME;
  try {
    process.env.HOME = home;
    const portfolio = join(home, 'Documents/Portfolio/iBird');
    const project = join(home, 'Development/MWG/ibird');
    await mkdir(portfolio, { recursive: true });
    await writeFile(join(portfolio, 'a.txt'), '');
    await mkdir(join(project, 'src'), { recursive: true });
    await writeFile(join(project, 'Package.swift'), '');
    assert.deepEqual(await findFolder({ name: 'ibird', children: ['Package.swift', 'src'] }), { matches: [project] });
    assert.deepEqual(await findFolder({ name: 'ibird', children: [] }), { matches: [project] });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
