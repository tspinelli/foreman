import './process-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForemanStore } from '../src/core/index.ts';
import { referenceEntries, shareFiles } from '../src/core/shared.ts';
import { removeCopy } from '../src/worker/cleanup.ts';
import { guardReferences, referenceGuard } from '../src/worker/references.ts';

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-reference-links-')));
  const repo = join(root, 'owner'), copies = join(root, 'copies'), tree = join(copies, 'trial', 'report');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const store = new ForemanStore(join(root, 'foreman-data'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(repo, 'data/a'), { recursive: true });
  await mkdir(join(copies, 'trial'), { recursive: true });
  git(repo, 'init', '-q');
  await writeFile(join(repo, '.gitignore'), '/data/\n/ref.db*\n/alias/\n/.env*\n/secrets.json\n');
  await writeFile(join(repo, 'data/a/.gitkeep'), '');
  git(repo, 'add', '.gitignore');
  git(repo, 'add', '-f', 'data/a/.gitkeep');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Fixture');
  git(repo, 'worktree', 'add', '-q', '--detach', tree);
  const source = join(repo, 'data/a/content'), link = join(tree, 'data/a/content');
  await mkdir(source);
  await writeFile(join(source, 'img.png'), 'one');
  await writeFile(join(repo, 'ref.db'), 'birds');
  const project = { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '', reference: ['data'] };
  return { root, repo, tree, copies, source, link, git, store, project, prepare: (reference = project.reference) => shareFiles({ ...project, reference }, tree, undefined, true, store) };
}

test('validates reference settings for mixed folders, private paths, links, and copied files', async t => {
  const f = await fixture(t);
  const check = (reference: string[]) => referenceEntries({ ...f.project, reference });
  assert.deepEqual((await check(['data'])).map(entry => entry.path), ['data']);
  for (const [path, reason] of [['.env', /Secret files/], ['secrets.json', /Secret files/], ['data/a/.gitkeep', /git ignores/], ['../x', /inside the project/]] as const) {
    await assert.rejects(check([path]), reason);
  }
  for (const share of [['data'], ['data/a/content/img.png']]) {
    await assert.rejects(referenceEntries({ ...f.project, share }), /already copied/);
  }
  await assert.rejects(referenceEntries({ ...f.project, share_agents: { 'data/a/content/img.png': false } }), /img\.png.*withheld/);
  await symlink(join(f.repo, 'data'), join(f.repo, 'alias'));
  await assert.rejects(check(['alias/a']), /alias is a link/);
  const secretPath = join(f.source, '.env');
  await writeFile(secretPath, '');
  await assert.rejects(check(['data']), /data\/a\/content\/\.env looks secret/);
  await unlink(secretPath);
  await f.prepare();
  await symlink(f.root, join(f.source, 'outside'));
  await assert.rejects(f.prepare(), /data\/a\/content\/outside is a link/);
});

test('links ignored data in report and reused copies, leaves Git clean, and safely removes the copy', async t => {
  const f = await fixture(t);
  await f.store.init(join(f.root, 'cache'));
  await f.prepare();
  for (const path of ['data', 'data/a']) assert.ok((await lstat(join(f.tree, path))).isDirectory());
  assert.equal(await readlink(f.link), f.source);
  assert.equal(await readFile(join(f.link, 'img.png'), 'utf8'), 'one');
  f.git(f.tree, 'clean', '-fd');
  await f.prepare();
  assert.equal(await readlink(f.link), f.source);
  assert.equal(f.git(f.tree, 'status', '--porcelain', '--untracked-files=all'), '');
  f.git(f.tree, 'add', '-A');
  assert.equal(f.git(f.tree, 'diff', '--cached', '--name-only'), '');
  assert.equal(f.git(f.repo, 'status', '--porcelain', '--untracked-files=all'), '');

  await f.store.writeProject(f.project);
  await f.store.writeSettings({ ...await f.store.readSettings(), worker: { worktree_root: f.copies, derived_data_root: join(f.root, 'derived') } });
  const before = await readdir(f.source);
  const fallback = join(f.root, 'fallback');
  await mkdir(fallback);
  await symlink(f.source, join(fallback, 'linked'));
  await rm(fallback, { recursive: true });
  await removeCopy(f.store, f.project, { worktree: f.tree, force: true });
  await assert.rejects(lstat(f.tree), { code: 'ENOENT' });
  assert.deepEqual(await readdir(f.source), before);
  assert.equal(await readFile(join(f.source, 'img.png'), 'utf8'), 'one');
});

test('keeps conflicting local entries and refuses links Git would report or track', async t => {
  const f = await fixture(t);
  await mkdir(f.link);
  await writeFile(join(f.link, 'local'), 'keep');
  await assert.rejects(f.prepare(), /data\/a\/content in the task copy is not the link/);
  assert.equal(await readFile(join(f.link, 'local'), 'utf8'), 'keep');

  await f.prepare(['ref.db']);
  f.git(f.tree, 'add', '-f', '--', 'ref.db');
  await assert.rejects(f.prepare([]), /Couldn't link ref\.db without git seeing it/);
  await assert.rejects(lstat(join(f.tree, 'ref.db')), { code: 'ENOENT' });
  f.git(f.tree, 'reset', '-q', '--', 'ref.db');

  await unlink(join(f.tree, '.gitignore'));
  await writeFile(join(f.tree, '.gitignore'), '!/ref.db\n');
  await assert.rejects(f.prepare(['ref.db']), /Couldn't link ref\.db without git seeing it/);
  await assert.rejects(lstat(join(f.tree, 'ref.db')), { code: 'ENOENT' });
});

test('retires recorded links across reuse, including when the last reference is removed', async t => {
  const f = await fixture(t);
  await f.prepare(['data', 'ref.db']);
  const database = join(f.tree, 'ref.db');
  assert.equal(await readlink(database), join(f.repo, 'ref.db'));
  await f.prepare(['data']);
  await assert.rejects(lstat(database), { code: 'ENOENT' });
  assert.equal(await readlink(f.link), f.source);

  await unlink(f.link);
  await symlink(f.source + '/', f.link);
  await assert.rejects(f.prepare([]), /could not verify removal of the retired reference link data\/a\/content/);
  assert.equal(await readlink(f.link), f.source + '/');
  await unlink(f.link);
  await symlink(f.source, f.link);
  await f.prepare([]);
  await assert.rejects(lstat(f.link), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.source, 'img.png'), 'utf8'), 'one');
  assert.equal(await readFile(join(f.repo, 'ref.db'), 'utf8'), 'birds');
});

test('reference snapshots detect changes through linked files and new sidecars', async t => {
  const f = await fixture(t);
  await f.prepare(['data', 'ref.db']);
  const project = { ...f.project, reference: ['data', 'ref.db'] };
  const database = join(f.tree, 'ref.db');
  assert.equal(await guardReferences(project, () => readFile(database, 'utf8')), 'birds');
  await assert.rejects(guardReferences(project, () => appendFile(database, 'x')), /changed ref\.db in your checkout/);
  await assert.rejects(guardReferences(project, () => writeFile(join(f.link, 'bird.db-journal'), 'journal')), /changed data\/a\/content in your checkout/);
  await assert.rejects(guardReferences(project, () => writeFile(join(f.repo, 'ref.db-journal'), 'journal')), /changed \. in your checkout/);
  const image = join(f.link, 'img.png');
  await assert.rejects(guardReferences(project, async () => {
    await writeFile(image, 'two');
    await utimes(image, new Date(2000), new Date(2000));
  }), /changed data\/a\/content\/img\.png/);
  assert.equal(await referenceGuard({ ...project, repo: '/unused', reference: [] }), undefined);
});
