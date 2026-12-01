import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { shareFiles } from '../src/core/shared.ts';
import { researchFiles } from '../src/worker/research-files.ts';
import { referenceTargets } from '../src/worker/references.ts';
import { researchSqlite } from '../src/worker/research-sqlite.ts';

async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-sqlite-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'owner'), tree = join(root, 'copy');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  await mkdir(repo);
  git('init', '-q');
  await writeFile(join(repo, '.gitignore'), '/assets/\n/private.db\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Fixture');
  git('worktree', 'add', '-q', '--detach', tree);
  await mkdir(join(repo, 'assets', 'content'), { recursive: true });
  const file = join(repo, 'assets', 'content', 'birds #1.db');
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE birds(id INTEGER, name TEXT);
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<250)
    INSERT INTO birds SELECT n, 'bird-' || n FROM seq;
  `);
  db.close();
  await writeFile(join(repo, 'assets', 'readme.txt'), 'reference');
  const project = { id: 'trial', name: 'Trial', repo, subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '', reference: ['assets'] };
  const store = { path: async (...parts: string[]) => join(root, 'foreman-data', ...parts) };
  await shareFiles(project, tree, undefined, false, store);
  const targets = await referenceTargets(project, tree);
  const path = 'assets/content/birds #1.db';
  return { file, tree, repo, path, targets, query: (sql: string, name = path, timeout?: number) => researchSqlite(repo, targets, [], { path: name, sql }, timeout) };
}

test('SQLite reads linked reference databases and returns bounded rows and schema', async t => {
  const f = await fixture(t);
  assert.ok((await lstat(join(f.tree, 'assets/content'))).isSymbolicLink());
  for (const name of [f.path, f.file, join(f.tree, f.path)]) {
    assert.equal(await f.query('SELECT name FROM birds WHERE id = 81;', name), 'name\nbird-81\n');
  }
  const schema = await f.query("SELECT name, type FROM pragma_table_info('birds')");
  assert.equal(schema, 'name\ttype\nid\tINTEGER\nname\tTEXT\n');
  assert.match(await f.query("SELECT name FROM sqlite_schema WHERE type = 'table'"), /birds/);
  const rows = await f.query('SELECT id FROM birds ORDER BY id');
  assert.match(rows, /^id\n1\n/);
  assert.match(rows, /\n200\n\n\[Output shortened/);
  assert.doesNotMatch(rows, /\n201\n/);
  const wide = await f.query("SELECT hex(zeroblob(1024)) AS long, zeroblob(3) AS blob FROM birds");
  assert.ok(Buffer.byteLength(wide) <= 100_000);
  assert.match(wide, new RegExp('0{1000}\\t<blob 3 bytes>'));
  assert.match(wide, /Output shortened/);
});

test('SQLite refuses private or unlisted files and limits query runtime', async t => {
  const f = await fixture(t);
  await assert.rejects(f.query('SELECT 1', 'private.db'), /outside the listed/);
  await assert.rejects(f.query('SELECT 1', 'assets/.env'), /Choose a SQLite reference file/);
  await assert.rejects(f.query('SELECT 1', 'assets/readme.txt'), /not a SQLite database/);
  await assert.rejects(researchSqlite(f.repo, f.targets, [f.path], { path: f.path, sql: 'SELECT 1' }), /not an available reference file/);
  await assert.rejects(f.query('WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq) SELECT max(n) FROM seq', f.path, 500), /timed out/);
  const root = join(f.repo, 'assets/readme.txt');
  assert.equal(await researchFiles([root], 'list_files', {}), root);
  await assert.rejects(researchFiles([root], 'write_file', { path: root }), /read-only tool/);
});

test('Research files follow named reference links and skip them in whole-copy searches', async t => {
  const f = await fixture(t);
  const folder = 'assets/content', name = folder + '/sample.txt', query = 'reference-only text';
  await writeFile(join(f.repo, name), query);
  await writeFile(join(f.repo, folder, 'withheld.txt'), query);
  const outside = await mkdtemp(join(tmpdir(), 'foreman-research-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, join(f.tree, 'other'));
  await symlink(join(f.repo, folder), join(f.tree, 'assets/other'));
  const call = (tool: string, input: { path?: string; query?: string }) =>
    researchFiles([f.tree, ...f.targets.map(({ target }) => target)], tool, input, ['withheld.txt'], f.targets);
  const files = await call('list_files', { path: folder });
  assert.ok((files as string).split('\n').includes(join(f.tree, name)));
  assert.doesNotMatch(files as string, /withheld\.txt/);
  assert.equal(await call('read_file', { path: name }), query);
  assert.equal(await call('search_files', { path: folder, query }), join(f.tree, name) + ':1: ' + query);
  assert.equal(await call('search_files', { path: 'assets', query }), join(f.tree, name) + ':1: ' + query);
  assert.ok((await call('list_files', { path: 'assets' }) as string).split('\n').includes(join(f.tree, name)));
  assert.equal(await call('search_files', { path: '.', query }), '');
  assert.equal(await call('search_files', { query }), '');
  await assert.rejects(call('list_files', { path: 'other' }), /Links and private files/);
  await assert.rejects(call('list_files', { path: 'assets/other' }), /Links and private files/);
  await assert.rejects(call('read_file', { path: folder + '/withheld.txt' }), /not available/);
  await writeFile(join(f.repo, folder, '.env'), 'synthetic private fixture');
  await assert.rejects(call('read_file', { path: folder + '/.env' }), /not available/);
  assert.doesNotMatch(await call('list_files', { path: folder }) as string, /\.env/);
});

test('SQLite rejects writes and leaves a WAL-mode reference untouched', async t => {
  const f = await fixture(t);
  const folder = join(f.repo, 'assets/content');
  const before = { files: await readdir(folder), data: await readFile(f.file), time: (await lstat(f.file)).mtimeMs };
  assert.deepEqual(before.files, ['birds #1.db']);
  for (const sql of [
    'INSERT INTO birds VALUES (0, 0)', 'UPDATE birds SET id = 0', 'DELETE FROM birds',
    'CREATE TABLE other(id)', 'DROP TABLE birds', "ATTACH 'other.db' AS other",
    "VACUUM INTO 'other.db'", 'PRAGMA writable_schema=ON', 'SELECT 1; SELECT 2',
    'WITH c AS (SELECT 1) INSERT INTO birds SELECT 0, 0 FROM c', "SELECT load_extension('ext')",
  ]) await assert.rejects(f.query(sql), /read-only|not authorized/);
  const exec = promisify(execFile), child = join(import.meta.dirname, '../src/worker/research-sqlite.ts');
  for (const sql of ['INSERT INTO birds VALUES (0, 0)', 'CREATE TABLE other(id)']) {
    await assert.rejects(exec(process.execPath, [child, '--query', f.file, sql]), /read-only/);
  }
  assert.equal(await f.query('SELECT count(*) AS count FROM birds'), 'count\n250\n');
  assert.deepEqual(await readdir(folder), before.files);
  assert.deepEqual(await readFile(f.file), before.data);
  assert.equal((await lstat(f.file)).mtimeMs, before.time);
});
