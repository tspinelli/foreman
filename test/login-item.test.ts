import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ForemanStore } from '../src/core/index.ts';
import { installLoginItem, uninstallLoginItem } from '../scripts/install-login-item.ts';

test('login item uses this checkout, explicit Node, logs and a temporary home only', async t => {
  const home = await mkdtemp(join(tmpdir(), 'foreman-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = await installLoginItem({ home, checkout: join(home, 'Example & Project'), node: '/opt/homebrew/bin/node' });
  const plist = await readFile(path, 'utf8');
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /Example &amp; Project/); assert.match(plist, /\/opt\/homebrew\/bin/);
  assert.match(plist, /data\/logs\/foreman.out.log/);
  const store = await ForemanStore.open(join(home, 'Example & Project', 'data'), { watch: false });
  t.after(() => store.close());
  assert.equal((await store.readSettings()).limits.max_parallel, 3);
  assert.equal((await store.listProjects()).length, 1);
  await uninstallLoginItem(home);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});
