import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { researchFiles } from '../src/worker/research-files.ts';

test('dependency source is readable by path and skipped by broader searches and listings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'research-dependencies-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const query = 'fixture source';
  for (const folder of ['node_modules/pkg', 'ios/Pods/Helper']) {
    await mkdir(join(root, folder), { recursive: true });
    const path = join(folder, 'Helper.swift');
    await writeFile(join(root, path), query);
    assert.equal(await researchFiles([root], 'read_file', { path }), query);
    assert.match(await researchFiles([root], 'search_files', { path: folder, query }) as string, /Helper\.swift:1: fixture source/);
  }
  await writeFile(join(root, 'ios', 'App.swift'), query);
  for (const path of [undefined, 'ios']) {
    for (const tool of ['list_files', 'search_files']) {
      const result = await researchFiles([root], tool, { path, query }) as string;
      assert.match(result, /App\.swift/);
      assert.doesNotMatch(result, /node_modules|Pods/);
    }
  }
  for (const name of ['.env', 'credentials.json']) {
    const path = join('node_modules/pkg', name);
    // Privacy refusals happen before a filesystem lookup, even for an absent file.
    await assert.rejects(researchFiles([root], 'read_file', { path }), /not available to research/);
  }
});
