import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture } from './context-fixture.ts';
import { taskCreationInput } from '../src/core/validation.ts';
import { alsoReadFor, alsoReadPrompt } from '../src/worker/also-read.ts';

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('Also read validates, normalizes and saves project selections for either task kind', async t => {
  const { root, store } = await fixture(t);
  const project = await store.getProject('trial');
  await store.writeProject({ ...project, id: 'other', repo: join(root, 'other') });
  await store.writeProject({ ...project, id: 'shared', name: 'Shared' });
  for (const kind of [undefined, 'research']) {
    const input = taskCreationInput({ kind, also_read: ['trial', 'other', 'other'] }, 'Read both');
    const task = await store.createTask(project.id, input);
    assert.deepEqual((await store.getTask(task.id)).also_read, ['other']);
  }
  const input = { title: 'Read another', request: '' };
  assert.equal((await store.createTask(project.id, { ...input, also_read: ['trial'] })).also_read, undefined);
  for (const also_read of ['other', [5], Array(11).fill('other'), ['gone']]) {
    await assert.rejects(store.createTask(project.id, taskCreationInput({ also_read }, input.title)), /Choose projects from the list for Also read/);
  }
  await assert.rejects(store.createTask(project.id, { ...input, also_read: ['shared'] }),
    /Shared uses the same Git repository as this project, so its files are already in the task's copy\. Leave it unticked\./);
});

test('Also read describes the checkout without running clean filters or changing Git metadata', async t => {
  const { root, repo, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), share_agents: { 'own-private.txt': false } };
  const other = join(await realpath(root), 'other');
  git(root, 'clone', '-q', '-b', 'main', repo, other);
  const src = join(other, 'base.txt'), marker = join(other, 'helper-ran');
  await writeFile(src, 'staged edit\n');
  git(other, 'add', 'base.txt');
  await writeFile(src, 'working edit\n');
  await writeFile(join(other, '.gitattributes'), 'base.txt filter=canary\n');
  git(other, 'config', 'filter.canary.clean', `touch "${marker}"; cat`);
  await store.writeProject({ ...project, id: 'other', name: 'Other', repo: other, share_agents: { 'other-private.txt': false } });
  const task = await store.createTask(project.id, { title: 'Read both', request: '', also_read: ['other'] });
  const gitDir = join(other, '.git');
  const snapshot = async () => ({
    index: await readFile(join(gitDir, 'index')), mtime: (await stat(join(gitDir, 'index'))).mtimeMs,
    refs: git(other, 'for-each-ref'), head: git(other, 'rev-parse', 'HEAD'), files: (await readdir(gitDir, { recursive: true })).sort(),
  });
  const before = await snapshot();
  const writable = { cwd: repo, worktree: repo, gitDir: join(repo, '.git') };
  const signal = AbortSignal.timeout(15000);
  assert.deepEqual(await alsoReadFor(store, project, { ...task, also_read: undefined }, writable, signal), { ok: [], skipped: [] });
  const result = await alsoReadFor(store, project, task, writable, signal);
  assert.deepEqual(result.ok, [{ id: 'other', name: 'Other', repo: other, folder: other, gitDir, branch: 'main', dirty: true, withheld: ['other-private.txt'] }]);
  assert.deepEqual(result.withheld, ['own-private.txt']);
  assert.match(alsoReadPrompt(result), /Other \(other\).*branch main, uncommitted changes: yes/);
  assert.match(alsoReadPrompt(result), /"project":"other","args":\["grep"/);
  assert.deepEqual(await snapshot(), before);
  assert.equal(await readFile(src, 'utf8'), 'working edit\n');
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('Also read reports unknown changes when a filter name contains an equals sign', async t => {
  const { root, repo, store } = await fixture(t);
  const project = await store.getProject('trial');
  const other = join(await realpath(root), 'other');
  const marker = join(other, 'helper-ran');
  git(root, 'clone', '-q', '-b', 'main', repo, other);
  await writeFile(join(other, 'base.txt'), 'working edit\n');
  await writeFile(join(other, '.gitattributes'), 'base.txt filter=a=b\n');
  git(other, 'config', 'filter.a=b.clean', `touch "${marker}"; cat`);
  await store.writeProject({ ...project, id: 'other', name: 'Other', repo: other });
  const task = await store.createTask(project.id, { title: 'Read both', request: '', also_read: ['other'] });
  const result = await alsoReadFor(store, project, task,
    { cwd: repo, worktree: repo, gitDir: join(repo, '.git') }, AbortSignal.timeout(15000));
  assert.equal(result.ok[0]?.dirty, 'unknown');
  assert.match(alsoReadPrompt(result), /Other \(other\).*uncommitted changes: unknown/);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('Also read skips missing, overlapping, symlinked and shared Git paths', async t => {
  const { root, repo, store } = await fixture(t);
  const project = await store.getProject('trial');
  const other = join(root, 'other'), worktree = join(other, 'worktree');
  const nested = join(worktree, 'nested'), linked = join(root, 'linked'), alias = join(root, 'alias');
  await mkdir(nested, { recursive: true });
  git(other, 'init', '-q');
  git(nested, 'init', '-q');
  git(repo, 'worktree', 'add', '-q', '--detach', linked, 'HEAD');
  await symlink(nested, alias);
  for (const [id, path] of Object.entries({ other, nested, linked, alias, missing: join(root, 'missing') })) {
    await store.writeProject({ ...project, id, repo: path });
  }
  const task = await store.createTask(project.id, { title: 'Read others', request: '', also_read: ['other', 'nested', 'linked', 'alias', 'missing'] });
  const result = await alsoReadFor(store, project, { ...task, also_read: [...task.also_read!, 'deleted'] },
    { cwd: worktree, worktree, gitDir: join(repo, '.git') }, AbortSignal.timeout(15000));
  assert.deepEqual(result.ok, []);
  assert.deepEqual(result.skipped.map(entry => entry.id), ['other', 'nested', 'linked', 'alias', 'missing', 'deleted']);
  assert.equal(result.skipped.filter(entry => /overlaps/.test(entry.reason)).length, 3);
  assert.match(alsoReadPrompt(result), /Skipped linked: It shares this task’s Git repository/);
});

test('the file MCP server reads an extra root and refuses private paths and write calls', async t => {
  const { root, repo } = await fixture(t);
  const other = join(await realpath(root), 'other');
  await mkdir(join(other, 'data'), { recursive: true });
  const publicFile = join(other, 'readme.txt');
  const blocked = ['.env', 'data/secrets.json', 'withheld.txt'].map(name => join(other, name));
  for (const path of [publicFile, ...blocked]) await writeFile(path, 'synthetic content\n');
  const before = await stat(publicFile);
  const call = (name: string, path: string) => ({ method: 'tools/call', params: { name, arguments: { path, content: 'overwrite' } } });
  const requests = [{ method: 'tools/list' }, call('write_file', publicFile), call('read_file', publicFile), ...blocked.map(path => call('read_file', path))];
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('../src/worker/research-files.ts', import.meta.url)),
    JSON.stringify(['withheld.txt']), '[]', repo, other], {
    encoding: 'utf8', input: requests.map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request })).join('\n') + '\n',
  }).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(output[0].result.tools.map((tool: { name: string }) => tool.name), ['read_file', 'list_files', 'search_files']);
  assert.match(output[1].error.message, /Unknown read-only tool/);
  assert.equal(output[2].result.content[0].text, 'synthetic content\n');
  for (const response of output.slice(3)) assert.match(response.error.message, /not available/);
  assert.equal((await stat(publicFile)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(publicFile, 'utf8'), 'synthetic content\n');
});
