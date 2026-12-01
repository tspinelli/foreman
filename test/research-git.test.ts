import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { researchGit } from '../src/worker/research-git.ts';

test('report Git reads shared committed history without private file contents or helpers', async t => {
  const repo = await mkdtemp(join(await realpath(tmpdir()), 'report-git-'));
  t.after(() => rm(repo, { recursive: true, force: true }).catch(error => {
    if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
  }));
  const git = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: repo, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  const stage = (file: string, content: string) => {
    const hash = git(['hash-object', '-w', '--stdin'], content);
    git(['update-index', '--add', '--cacheinfo', '100644', hash, file]);
    return hash;
  };
  const commit = (message: string) => git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', message]);
  git(['init', '-q', '-b', 'main']);
  const secret = 'synthetic-history-canary';
  const blob = stage('.env', secret + '\n');
  stage('nested/.EnV/key.txt', secret + '\n');
  stage('nested/config[local].txt', secret + '\n');
  stage('nested/colon:.env', secret + '\n');
  stage('nested/backslash\\.env', secret + '\n');
  stage('nested/readme.txt', 'public nested file\n');
  stage('src.txt', 'public base\n');
  commit('first release');
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'tag', '-a', '-m', 'release note', 'v1']);
  git(['tag', 'blob-tag', blob]);
  stage('.env.example', secret + '\n');
  commit('private-only change');
  stage('src.txt', 'public update\n');
  commit('next release');
  const head = git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', git(['write-tree']), '-p', 'v1^{commit}', '-p', 'HEAD', '-m', 'release merge']);
  git(['update-ref', 'refs/remotes/origin/main', head]);

  const marker = join(repo, 'helper-ran');
  const helper = join(repo, 'helper.sh');
  await writeFile(helper, '#!/bin/sh\ntouch "$(dirname "$0")/helper-ran"\ncat\n', { mode: 0o700 });
  for (const key of ['gpg.program', 'core.alternateRefsCommand', 'filter.canary.clean', 'diff.canary.textconv']) git(['config', key, helper]);
  const worktree = join(repo, 'copy');
  git(['worktree', 'add', '--quiet', '--detach', '--no-checkout', worktree, head]);
  await writeFile(join(worktree, '.gitattributes'), 'src.txt filter=canary diff=canary\n');
  await writeFile(join(worktree, 'src.txt'), 'uncommitted edit\n');
  const read = (...args: string[]) => researchGit(worktree, args, ['nested/config[local].txt']);

  const pathLog = await read('log', '--oneline', '-2', '--', 'src.txt');
  assert.match(pathLog, /first release/);
  assert.doesNotMatch(pathLog, /release merge|private-only change/);
  const range = 'v1..HEAD';
  const patchLog = await read('log', '-p', range);
  const showRange = await read('show', range);
  for (const output of [await read('log', '--oneline', range), patchLog, showRange]) {
    assert.match(output, /release merge/);
    assert.match(output, /next release/);
    assert.match(output, /private-only change/);
  }
  for (const output of [patchLog, showRange]) assert.match(output, /\+public update/);
  const show = await read('show', 'v1');
  assert.match(show, /first release[\s\S]*\+public base/);
  assert.equal(await read('show', 'v1:src.txt'), 'public base\n');
  const all = await read('show', '--all');
  assert.match(all, /next release/);
  for (const output of [show, all, patchLog, showRange, await read('diff', 'v1', 'HEAD')]) {
    assert.doesNotMatch(output, /synthetic-history-canary|\.env\.example|config\[local\]\.txt|uncommitted edit/);
  }
  assert.match(await read('diff', '--stat', 'v1', 'HEAD', '--', 'src.txt'), /src\.txt/);
  assert.match(await read('blame', '-L', '1,1', '--', 'src.txt'), /public update/);
  assert.match(await read('tag'), /^v1$/m);
  assert.doesNotMatch(await read('tag', '--format=%(contents)', 'blob-tag'), /synthetic-history-canary/);
  assert.match(await read('branch', '-r'), /origin\/main/);
  assert.equal((await read('rev-list', '--count', range)).trim(), '3');
  assert.match(await read('grep', '-n', '-e', 'public', 'v1'), /src\.txt:1:public base/);
  assert.equal(await read('grep', 'synthetic-history'), '');
  assert.match(await read('ls-tree', 'v1', '--', 'src.txt'), /blob .*src\.txt/);
  for (const args of [
    ['ls-tree', 'v1'], ['ls-tree', '-r', 'v1'], ['ls-tree', '-r', '--name-only', 'v1'],
    ['show', 'v1:.'], ['show', 'v1:nested'], ['cat-file', '-p', 'v1:nested'],
  ]) {
    const output = await read(...args);
    assert.doesNotMatch(output, /\.env|config\[local\]\.txt|colon:|backslash/i);
    assert.match(output, args.at(-1) === 'v1:nested' ? /readme\.txt/ : /src\.txt/);
    if (args[0] === 'show') assert.match(output, /^tree [^\n]+\n\n/);
  }
  await assert.rejects(read('show', 'v1', 'v1:nested'), /one folder at a time/);
  assert.equal(await read('cat-file', '-p', 'v1:src.txt'), 'public base\n');
  assert.equal(await read('describe', '--tags', 'v1'), 'v1\n');
  assert.equal(await read('merge-base', 'origin/main', 'HEAD'), head + '\n');

  for (const args of [
    ['commit'], ['checkout'], ['tag', '-d', 'v1'], ['fetch'], ['diff', '--cached', 'HEAD'],
    ['log', '--show-signature'], ['log', '--alternate-refs'], ['log', '--format=format:%+G?'],
    ['log', '--format=%G?'], ['log', '--follow', '--', 'src.txt'], ['log', '-L1,5:src.txt'],
    ['tag', '-v', 'v1'], ['tag', '--format=%(raw)', 'blob-tag'],
  ]) await assert.rejects(read(...args), /not allowed|not available|only run/);
  for (const args of [
    ['show', 'v1:.env'], ['show', 'v1:./nested/../.env'], ['show', 'v1:nested/config[local].txt'],
    ['grep', '-e', 'synthetic', 'v1', '--', 'nested/.EnV/key.txt'],
    ['cat-file', '-p', blob], ['show', 'blob-tag'], ['show', ':src.txt'],
    ['cat-file', '-p', 'HEAD^{tree}'], ['diff', 'HEAD'],
  ]) await assert.rejects(read(...args), /private|committed/);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('the Git MCP server routes selected projects through the same history guard', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'other-project-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const own = join(root, 'own'), other = join(root, 'other');
  const git = (cwd: string, args: string[], input?: string) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  for (const [repo, contents] of [[own, 'own initial'], [other, 'other initial']]) {
    git(root, ['init', '-q', '-b', 'main', repo]);
    await writeFile(join(repo, 'file.txt'), contents + '\n');
    git(repo, ['add', 'file.txt']);
    if (repo === other) for (const path of ['.env', 'withheld.txt', 'data/secrets.json']) {
      const hash = git(repo, ['hash-object', '-w', '--stdin'], 'private canary\n');
      git(repo, ['update-index', '--add', '--cacheinfo', '100644', hash, path]);
    }
    git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Base']);
  }
  await writeFile(join(other, 'file.txt'), 'staged edit\n');
  git(other, ['add', 'file.txt']);
  await writeFile(join(other, 'file.txt'), 'unstaged edit\n');
  const gitDir = join(other, '.git');
  const snapshot = async () => ({
    status: git(other, ['status', '--porcelain=v2']), head: git(other, ['rev-parse', 'HEAD']), refs: git(other, ['for-each-ref']),
    index: await readFile(join(gitDir, 'index')), mtime: (await stat(join(gitDir, 'index'))).mtimeMs,
    files: (await readdir(gitDir, { recursive: true })).sort(),
  });
  const before = await snapshot();
  const run = (cwd: string, ...queries: { project?: string; args: string[] }[]) => {
    const requests = [{ method: 'tools/list' }, ...queries.map(args => ({ method: 'tools/call', params: { name: 'git', arguments: args } }))];
    const input = requests.map((request, id) => JSON.stringify({ jsonrpc: '2.0', id, ...request })).join('\n') + '\n';
    return execFileSync(process.execPath, [fileURLToPath(new URL('../src/worker/research-git.ts', import.meta.url)), '[]', cwd,
      JSON.stringify({ other: { repo: other, withheld: ['withheld.txt'] } }), join(own, '.git')], { input, encoding: 'utf8' })
      .trim().split('\n').map(line => JSON.parse(line).result);
  };
  const query = (...args: string[]) => ({ project: 'other', args });
  const [list, ownFile, otherFile, grep, log, tree, tag, branch, ...refused] = run(own,
    { args: ['show', 'HEAD:file.txt'] }, query('show', 'HEAD:file.txt'), query('grep', '-n', '-e', 'other'),
    query('log', '-p'), query('ls-tree', '-r'), query('tag', 'x'), query('branch', 'new', 'HEAD'),
    query('show', 'HEAD:.env'), query('cat-file', '-p', 'HEAD:.env'), query('show', 'HEAD:withheld.txt'), query('show', 'HEAD:data/secrets.json'),
    query('tag', '-d', 'x'), query('update-ref'), query('checkout'), query('-c', 'core.hooksPath=helper'),
    query('--git-dir=other'), { project: 'constructor', args: ['log'] });
  assert.deepEqual(list.tools[0].inputSchema.properties.project, { type: 'string', enum: ['other'] });
  assert.equal(ownFile.content[0].text, 'own initial\n');
  assert.equal(otherFile.content[0].text, 'other initial\n');
  assert.match(grep.content[0].text, /file\.txt:1:other initial/);
  assert.match(log.content[0].text, /\+other initial/);
  assert.match(tree.content[0].text, /file\.txt/);
  for (const result of [tag, branch]) assert.equal(result.content[0].text, '');
  for (const result of [grep, log, tree]) assert.doesNotMatch(result.content[0].text, /private canary|\.env|withheld\.txt|secrets\.json/);
  for (const result of refused) assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(refused.at(-1).content[0].text, /You can read only these other projects: other/);
  const [, noProject, selected] = run('', { args: ['log'] }, query('show', 'HEAD:file.txt'));
  assert.equal(noProject.isError, true);
  assert.match(noProject.content[0].text, /Name one of these projects: other/);
  assert.equal(selected.content[0].text, 'other initial\n');
  assert.deepEqual(await snapshot(), before);
  assert.equal(await readFile(join(other, 'file.txt'), 'utf8'), 'unstaged edit\n');
});

async function linkedHistory(t: import('node:test').TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'pinned-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), worktree = join(root, 'copy'), other = join(root, 'other');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  const commit = async (cwd: string, contents: string) => {
    await writeFile(join(cwd, 'a.txt'), contents + '\n');
    git(cwd, 'add', 'a.txt');
    git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', contents);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  git(root, 'init', '-q', '-b', 'main', repo);
  const base = await commit(repo, 'base text');
  const head = await commit(repo, 'updated text');
  git(repo, 'tag', 'v1', base);
  git(repo, 'branch', 'second', base);
  git(repo, 'worktree', 'add', '-q', '--detach', worktree, head);
  git(root, 'init', '-q', '-b', 'main', other);
  await commit(other, 'other repository text');
  const common = join(repo, '.git'), gitDir = git(worktree, 'rev-parse', '--absolute-git-dir');
  const marker = join(root, 'helper-ran'), helper = join(root, 'marker.sh');
  await writeFile(helper, `#!/bin/sh\nprintf '%s\\n' ran >> '${marker.replaceAll("'", "'\\''")}'\n`, { mode: 0o700 });
  return { root, repo, worktree, other, git, base, head, common, gitDir, marker, helper,
    read: (...args: string[]) => researchGit(worktree, args, [], common) };
}

test('the git tool runs no program from a hostile repository config', async t => {
  const { root, repo, worktree, other, git, base, head, common, gitDir, marker, helper, read } = await linkedHistory(t);
  const hooks = join(root, 'hooks'), included = join(root, 'included.config'), trace = join(root, 'trace');
  const commands = ['log', 'show', 'diff', 'blame', 'grep', 'tag', 'branch', 'rev-list', 'ls-tree', 'cat-file', 'describe', 'merge-base'];
  await mkdir(hooks);
  for (const name of ['post-index-change', 'reference-transaction', 'pre-auto-gc', 'fsmonitor-watchman']) await symlink(helper, join(hooks, name));
  const keys = [
    'core.fsmonitor', 'core.pager', 'core.sshCommand', 'core.editor', 'core.askPass', 'core.alternateRefsCommand',
    'diff.external', 'diff.hostile.command', 'diff.hostile.textconv', 'filter.hostile.clean', 'filter.hostile.smudge', 'filter.hostile.process',
    'gpg.program', 'gpg.ssh.program', 'gpg.x509.program', 'credential.helper', 'uploadpack.packObjectsHook', 'hook.hostile.command',
    ...['log', 'show', 'diff', 'blame', 'grep', 'tag', 'branch'].map(name => `pager.${name}`),
  ];
  const hostile = [
    ...keys.map(key => [key, helper]), ...commands.map(name => [`alias.${name}`, `!${helper}`]),
    ['core.hooksPath', hooks], ['core.worktree', other], ['filter.hostile.required', 'true'], ['log.showSignature', 'true'],
    ['hook.hostile.event', 'post-index-change'], ['trace2.eventTarget', trace], ['protocol.ext.allow', 'always'],
    ['remote.origin.url', `ext::${helper}`], ['remote.origin.promisor', 'true'],
  ];
  for (const [key, value] of hostile) git(root, 'config', '--file', included, key, value);
  git(repo, 'config', 'extensions.worktreeConfig', 'true');
  git(repo, 'config', 'include.path', included);
  git(repo, 'config', `includeIf.gitdir:${gitDir}.path`, included);
  const config = await readFile(included, 'utf8');
  await writeFile(join(common, 'config'), config, { flag: 'a' });
  await writeFile(join(gitDir, 'config.worktree'), config);
  await writeFile(join(common, 'info', 'attributes'), '* diff=hostile filter=hostile\n');
  await writeFile(join(worktree, 'a.txt'), 'uncommitted text\n');

  assert.match(await read('log', '-p'), /\+updated text/);
  assert.match(await read('show', 'HEAD'), /\+updated text/);
  assert.equal(await read('show', 'HEAD:a.txt'), 'updated text\n');
  assert.match(await read('diff', base, head), /-base text\n\+updated text/);
  assert.match(await read('blame', 'a.txt'), /updated text/);
  assert.match(await read('grep', 'updated'), /a\.txt:updated text/);
  assert.equal(await read('tag', '-l'), 'v1\n');
  assert.match(await read('branch', '-a'), /second/);
  assert.equal(await read('rev-list', '--count'), '2\n');
  assert.match(await read('ls-tree', '-r'), /blob .*a\.txt/);
  assert.equal(await read('cat-file', '-p', 'HEAD:a.txt'), 'updated text\n');
  assert.match(await read('describe', '--tags', 'HEAD'), /^v1-1-g/);
  assert.equal(await read('merge-base', 'HEAD', 'second'), base + '\n');
  await assert.rejects(stat(marker), { code: 'ENOENT' });
  await assert.rejects(stat(trace), { code: 'ENOENT' });
});

test("the git tool stays on the task's own repository", async t => {
  const { repo, worktree, other, git, common, gitDir, marker, helper, read } = await linkedHistory(t);
  const dotGit = join(worktree, '.git'), otherGit = join(other, '.git');
  git(other, 'config', 'core.fsmonitor', helper);
  const gitfile = await readFile(dotGit, 'utf8');
  await writeFile(dotGit, `gitdir: ${otherGit}\n`);
  await assert.rejects(read('log'), /Git folder points somewhere else/);
  const nestedGitfile = join(common, 'worktrees', 'redirect');
  await writeFile(nestedGitfile, `gitdir: ${otherGit}\n`);
  await writeFile(dotGit, `gitdir: ${nestedGitfile}\n`);
  await assert.rejects(read('log'), /Git folder points somewhere else/);
  await rm(nestedGitfile);
  await assert.rejects(stat(marker), { code: 'ENOENT' });
  await writeFile(dotGit, gitfile);

  await writeFile(join(gitDir, 'commondir'), otherGit + '\n');
  const log = await read('log', '--format=oneline');
  assert.match(log, /updated text[\s\S]*base text/);
  assert.doesNotMatch(log, /other repository text/);
  git(repo, 'config', 'core.worktree', other);
  assert.equal(await read('log', '--format=oneline'), log);
  assert.equal(await read('show', 'HEAD:a.txt'), 'updated text\n');

  for (const name of ['alternates', 'http-alternates']) {
    const alternate = join(common, 'objects', 'info', name);
    await writeFile(alternate, join(otherGit, 'objects') + '\n');
    await assert.rejects(read('log'), /uses alternate Git objects/);
    await rm(alternate);
  }
  const pack = join(common, 'objects', 'pack');
  await rm(pack, { recursive: true });
  await symlink(join(otherGit, 'objects', 'pack'), pack);
  await assert.rejects(read('log'), /Git folder points somewhere else/);
});
