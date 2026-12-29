import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shareFiles } from '../src/core/shared.ts';
import type { Project } from '../src/core/types.ts';

async function inputs(t: test.TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'foreman-share-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), tree = join(root, 'tree');
  execFileSync('git', ['init', '-q', repo]);
  await fs.writeFile(join(repo, '.gitignore'), 'assets/\n');
  for (const dir of [repo, tree]) await fs.mkdir(join(dir, 'assets/db'), { recursive: true });
  await fs.writeFile(join(repo, 'assets/db/a'), 'source', { mode: 0o751 });
  return { repo, tree, project: { repo, subdir: '', share: ['assets'] } as Project };
}

test('sharing checks each directory once per pass and preserves modes and existing files', async t => {
  const { repo, tree, project } = await inputs(t);
  for (let i = 0; i < 50; i++) await fs.writeFile(join(repo, 'assets/db/b' + i), 'input');
  const target = join(tree, 'assets/db/a');
  await shareFiles(project, tree);
  assert.equal((await fs.stat(target)).mode & 0o777, (await fs.stat(join(repo, 'assets/db/a'))).mode & 0o777);
  await fs.writeFile(target, 'local');
  const spy = t.mock.method(fs, 'lstat');
  syncBuiltinESMExports();
  try {
    await shareFiles(project, tree);
    for (const dir of [repo, tree]) for (const path of ['assets', 'assets/db', 'assets/db/b49']) {
      assert.equal(spy.mock.calls.filter(call => call.arguments[0] === join(dir, path)).length, 1, path);
    }
  } finally { spy.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(await fs.readFile(target, 'utf8'), 'local');
});

test('sharing refuses linked parents on either side after a sibling file', async t => {
  const { repo, tree, project } = await inputs(t);
  await fs.mkdir(join(repo, 'assets/db/z'));
  await fs.writeFile(join(repo, 'assets/db/z/file'), 'input');
  await fs.symlink(repo, join(tree, 'assets/db/z'));
  await assert.rejects(shareFiles(project, tree), /symbolic link/);
  assert.equal(await fs.readFile(join(tree, 'assets/db/a'), 'utf8'), 'source');
  await fs.symlink('z', join(repo, 'assets/db/link'));
  await assert.rejects(shareFiles({ ...project, share: ['assets/db/a', 'assets/db/link/file'] }, tree), /symbolic link/);
});

test('sharing copies an ignored nested Git repository without overwriting local files', async t => {
  const { repo, tree, project } = await inputs(t);
  const vendor = join(repo, 'assets/vendor'), target = join(tree, 'assets/vendor/input');
  execFileSync('git', ['init', '-q', vendor]);
  await fs.writeFile(join(vendor, 'input'), 'source');
  await shareFiles(project, tree);
  assert.equal(await fs.readFile(target, 'utf8'), 'source');
  await fs.writeFile(target, 'local');
  await shareFiles(project, tree);
  assert.equal(await fs.readFile(target, 'utf8'), 'local');
});

test('sharing batches nested files by folder and retries only the failed group', async t => {
  const { repo, tree, project } = await inputs(t);
  const bin = join(tree, 'bin'), log = join(bin, 'calls');
  await fs.mkdir(bin);
  await fs.writeFile(join(bin, 'cp'), `#!/bin/sh
echo "$1 $2" >> "$(dirname "$0")/calls"
case "$1:$3" in
  -Rcn:*/db/a) exit 1 ;;
esac
exec /bin/cp "$@"
`, { mode: 0o755 });
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = bin + ':' + path;
  await fs.mkdir(join(repo, 'assets/db/nested'));
  await fs.writeFile(join(repo, 'assets/db/b'), 'second');
  await fs.writeFile(join(tree, 'assets/db/b'), 'local');
  await fs.writeFile(join(repo, 'assets/db/c'), 'third');
  for (let i = 0; i < 50; i++) await fs.writeFile(join(repo, 'assets/db/nested/-' + i), String(i), { mode: 0o751 });
  await shareFiles(project, tree);
  assert.deepEqual((await fs.readFile(log, 'utf8')).trim().split('\n'), ['-Rcn --', '-Rc -n', '-Rc -n', '-Rcn --']);
  assert.equal(await fs.readFile(join(tree, 'assets/db/a'), 'utf8'), 'source');
  assert.equal(await fs.readFile(join(tree, 'assets/db/b'), 'utf8'), 'local');
  assert.equal(await fs.readFile(join(tree, 'assets/db/c'), 'utf8'), 'third');
  for (let i = 0; i < 50; i++) {
    const file = 'assets/db/nested/-' + i;
    assert.equal(await fs.readFile(join(tree, file), 'utf8'), String(i));
    assert.equal((await fs.stat(join(tree, file))).mode, (await fs.stat(join(repo, file))).mode);
  }
});
