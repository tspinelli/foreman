import assert from 'node:assert/strict';
import test from 'node:test';
import { lstat, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { fixture } from './context-fixture.ts';
import { fixture as serverFixture } from './server-fixture.ts';
import { git as readGit, repoCheck } from '../src/core/repositories.ts';
import { ProjectDownload, projectHost } from '../src/server/project-download.ts';
import { runLinkGit } from '../src/server/skill-link.ts';
import { SelfUpdate } from '../src/server/self-update.ts';

const link = 'https://code.example.org/group/tree/src/-/blob.git';
const gone = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' });

async function projectForm(api: (url: string, options: any) => unknown) {
  const source = await readFile(new URL('../src/ui/page-project-new.js', import.meta.url), 'utf8');
  const fields: Record<string, any> = {};
  const getElementById = (id: string) => fields[id] ??= {
    value: '', isConnected: true, parentElement: { append() {} }, replaceChildren() {}, classList: { add() {}, toggle() {} },
    addEventListener(name: string, fn: Function) { fields[id][name] = fn; },
  };
  const page = runInNewContext(source.slice(source.indexOf('const projectNew =')) + '\nprojectNew', {
    document: { getElementById }, view: {}, trail: () => '', api, clearTimeout() {}, setTimeout() {},
  });
  await page.load();
  return fields;
}

test('Add a project suggests the repository name, resumes without another start and checks the downloaded folder', async () => {
  const calls: string[] = [];
  let status: any = null;
  const open = () => projectForm((url, options) => {
    calls.push((options?.method || 'GET') + ' ' + url);
    if (url === '/api/repo-check') return { ok: false, error: 'Checked ' + options.body.path };
    if (options) status = { state: 'running', path: options.body.path, message: 'Receiving objects 10%' };
    return status;
  });
  const form = await open(), input = form['pf-path'];
  assert.equal(form['pf-check'].textContent, 'Continue');
  await form['pf-check'].click();
  assert.equal(form['pf-check-msg'].textContent, 'Paste a git link or choose a folder.');
  input.value = '~/Development/local'; input.input();
  assert.equal(form['pf-check'].textContent, 'Check folder');
  input.value = ''; input.input();
  assert.equal(form['pf-check'].textContent, 'Continue');
  input.value = 'https://code.example/team/project/.git/'; input.input();
  assert.equal(form['pf-to'].value, '~/Development/project');
  input.value = 'ssh://git@code.example/.git'; input.input();
  assert.equal(form['pf-to'].value, '');
  input.value = 'git@code.example:team/app.git'; input.input();
  assert.equal(form['pf-to'].value, '~/Development/app');
  assert.equal(form['pf-check'].textContent, 'Download and check');
  form['pf-to'].value = '~/Development/custom';
  await form['pf-check'].click();
  assert.equal((await open())['pf-stop'].hidden, false);
  status.state = 'done';
  const done = await open();
  assert.equal(done['pf-check-msg'].textContent, 'Checked ~/Development/custom');
  assert.deepEqual(calls, ['GET /api/project-download', 'POST /api/project-download', 'GET /api/project-download', 'GET /api/project-download', 'POST /api/repo-check']);
});

test('Save it in appends the repository name and preserves picked and typed paths', async () => {
  let cancel = false;
  const form = await projectForm((url, options) => {
    if (url === '/api/pick-folder') return cancel ? { cancelled: true } : { path: '/Users/me/Development', displayPath: '~/Development' };
    if (options) return { state: 'running', message: 'Downloading… Resolving deltas 100%' };
    return null;
  });
  const input = form['pf-path'], target = form['pf-to'], picker = form['pf-to-pick'];
  input.value = link; input.input();
  target.value = '~/custom'; target.input();
  const picking = picker.click({ target: picker });
  assert.equal(picker.disabled, true);
  await picking;
  assert.equal(picker.disabled, false);
  input.value = 'git@code.example:team/app.git'; input.input();
  assert.equal(target.value, '~/Development/blob');
  assert.match(form['pf-to-hint'].textContent, /creates blob /);
  target.value = '~/Development/app'; target.input();
  input.value = link; input.input();
  cancel = true;
  await picker.click({ target: picker });
  assert.equal(target.value, '~/Development/app');
  await form['pf-check'].click();
  assert.equal(picker.disabled, true);
  assert.equal(form['pf-check-msg'].textContent, 'Downloading… Resolving deltas 100%. Stop removes the partial download.');
});

test('dropping a git link on the board or form fills the form without downloading, even with Files', async () => {
  const calls: string[] = [];
  const form = await projectForm((url, options) => { calls.push((options?.method || 'GET') + ' ' + url); });
  form['pf-path'].dispatchEvent = (event: Event) => form['pf-path'][event.type]();
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const handlers: Record<string, Function> = {}, location = { pathname: '/' };
  const msg = { dataset: {}, setAttribute() {}, textContent: '' };
  let dragging = true;
  const attached: unknown[] = [], note = { dataset: { draft: 'note' } };
  const card = { querySelector: () => msg, classList: { contains: () => false, add() {} } };
  const document = {
    addEventListener(type: string, fn: Function) { handlers[type] = fn; },
    getElementById: (id: string) => form[id], querySelector: (selector: string) =>
      selector === ".proj.dragging" ? dragging && card : selector === "textarea[data-draft]" ? note : card, querySelectorAll: () => [],
  };
  runInNewContext(source.slice(source.indexOf('let folderDropRequest'), source.indexOf('document.addEventListener("click"', source.indexOf('let folderDropRequest'))),
    { document, location, Event, addNoteFiles(_: string, files: unknown[]) { attached.push(...files); }, go(path: string) { location.pathname = path; } });
  const move = { target: { closest: () => card }, dataTransfer: { types: ['text/plain'], dropEffect: 'move' },
    preventDefault() { assert.fail('Project moves belong to the board'); } };
  handlers.dragover(move);
  handlers.drop(move);
  assert.equal(move.dataTransfer.dropEffect, 'move');
  dragging = false;
  const image = { kind: 'file', type: 'image/png' };
  let prevented = 0;
  const webImage = { target: { closest: (selector: string) => selector.includes('textarea') ? note : null },
    dataTransfer: { types: ['Files', 'text/uri-list'], items: [image], files: [image] }, preventDefault() { prevented++; } };
  handlers.dragover(webImage);
  handlers.drop(webImage);
  assert.equal(prevented, 2);
  assert.deepEqual(attached, [image]);
  for (const files of [false, true]) {
    const data: Record<string, string> = files ? { Files: '', 'text/plain': 'git@code.example:team/app.git' }
      : { 'text/uri-list': '# comment\r\n' + link + '\r\nhttps://example.org/second', 'text/plain': 'other' };
    const event = {
      target: { closest: (selector: string) => selector.startsWith('.proj.add') ? card : null }, preventDefault() {},
      dataTransfer: { types: Object.keys(data), getData: (type: string) => data[type] },
    };
    handlers.dragover(event);
    if (!files) assert.equal(msg.textContent, 'Drop to use this link');
    await handlers.drop(event);
    assert.equal(location.pathname, '/projects/new');
    assert.equal(form['pf-path'].value, files ? data['text/plain'] : link);
    assert.equal(form['pf-destination'].hidden, false);
    assert.equal(form['pf-check'].textContent, 'Download and check');
  }
  assert.deepEqual(calls, ['GET /api/project-download']);
});

test('cancelling the chooser preserves the pending check and choosing a folder supersedes it', async () => {
  const checks: ReturnType<typeof Promise.withResolvers<unknown>>[] = [], paths: string[] = [];
  let chosen = '';
  const form = await projectForm((url, options) => {
    if (url === '/api/pick-folder') return { path: chosen };
    if (url !== '/api/repo-check') return null;
    paths.push(options.body.path);
    const pending = Promise.withResolvers<unknown>();
    checks.push(pending);
    return pending.promise;
  });
  const btn = form['pf-check'], picker = form['pf-pick'], msg = form['pf-check-msg'];
  form['pf-path'].value = '/first';
  const first = btn.click();
  await picker.click({ target: picker });
  checks[0].resolve({ ok: false, error: 'First result' }); await first;
  assert.equal(btn.textContent, 'Check folder');
  assert.equal(msg.textContent, 'First result');
  const old = btn.click();
  chosen = '/second';
  await picker.click({ target: picker });
  assert.deepEqual(paths, ['/first', '/first', '/second']);
  checks[1].resolve({ ok: false, error: 'Old result' }); await old;
  assert.equal(btn.disabled, true);
  checks[2].resolve({ ok: false, error: 'Second result' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(msg.textContent, 'Second result');
  assert.equal(btn.disabled, false);
});

test('project links preserve nested paths and go to one full noninteractive clone as separate arguments', async t => {
  const { store, root } = await fixture(t);
  const calls: Parameters<typeof runLinkGit>[] = [];
  const download = new ProjectDownload(store, { git: async (...args) => { calls.push(args); return ''; } });
  for (const url of [link, 'ssh://git@private.example:2222/tree/owner/src/project.git', 'git@code.example:team/repo']) {
    const path = join(root, 'project ' + calls.length);
    download.start({ link: ' ' + url + ' ', path });
    await download.finished;
    assert.equal(download.view()?.state, 'done');
    const [args, { env }] = calls.at(-1)!;
    assert.deepEqual(args, ['-c', 'credential.interactive=never', '-c', 'core.hooksPath=/dev/null',
      'clone', '--progress', '--no-recurse-submodules', '--', url, join(await realpath(root), 'project ' + (calls.length - 1))]);
    assert.ok((await lstat(path)).isDirectory());
    assert.equal(env.GIT_ALLOW_PROTOCOL, 'https:ssh');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.match(env.GIT_SSH_COMMAND!, /BatchMode=yes .*StrictHostKeyChecking=yes/);
    assert.ok(!Object.keys(env).some(key => /TOKEN|API_?KEY|GIT_LFS_SKIP_SMUDGE/i.test(key)));
  }
  assert.equal(calls.length, 3);
  download.clear();
  assert.equal(download.view(), null);
});

test('unsafe links never echo the input and the server cannot opt into local clones', async t => {
  for (const url of ['-ssh://host/r', 'file:///repo', 'http://host/r', 'git://host/r', 'ext::command', 'helper::repo',
    'https://private@host/repo', 'https://user:private@host/r', 'ssh://user:private@host/r', 'git@-host:repo',
    'git@host:-repo', 'ssh://-user@host/r', 'ssh://git@-host/r', 'https://host/r?private', 'ssh://host/r#private',
    'git@host:owner/../r', 'https://host/%2e%2e/r', 'git@host:a b', 'https://host/a\\b', 'ssh://host/a\nb']) {
    assert.throws(() => projectHost(url), error => !String(error).includes('private'));
  }
  assert.throws(() => projectHost('https://user@host/repo'), /login saved on this Mac/);
  const { json, dir } = await serverFixture(t, undefined, { sample: false, inMemory: true });
  const response = await json('/api/project-download', 'POST', { link: pathToFileURL(dir).href, path: join(dir, 'new'), allowLocal: true });
  assert.equal(response.status, 400);
  assert.equal((await json('/api/project-download')).data, null);
});

test('server reserves a download before folder checks, holds restarts and retains the result', async t => {
  let update!: SelfUpdate;
  const { json, dir, store } = await serverFixture(t, store => ({ selfUpdate: update = new SelfUpdate(store, { enabled: false }) }), { sample: false, inMemory: true });
  const settings = await store.readSettings(), release = Promise.withResolvers<void>();
  t.mock.method(store, 'readSettings', async () => { await release.promise; return settings; });
  const path = join(dir, 'new');
  const start = await json('/api/project-download', 'POST', { link, path });
  assert.equal(start.data.state, 'running');
  assert.deepEqual((await json('/api/project-download')).data, start.data);
  assert.match(update.options.restartBlocked?.() ?? '', /project download/);
  const finished = update.options.waitForDownload?.();
  assert.ok(finished);
  release.resolve();
  await finished;
  assert.equal(update.options.restartBlocked?.(), undefined);
  assert.equal((await json('/api/project-download')).data.state, 'failed');
  await gone(path);
});

test('destinations exclude existing entries, missing parents, repositories and real Foreman folders', async t => {
  const { store, root, repo } = await fixture(t);
  const work = join(root, 'work'), bare = join(root, 'bare'), empty = join(root, 'empty');
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: work } });
  await mkdir(work); await mkdir(empty); await mkdir(bare);
  await mkdir(join(bare, 'objects')); await mkdir(join(bare, 'refs')); await writeFile(join(bare, 'HEAD'), 'ref: refs/heads/main\n');
  await symlink(work, join(root, 'alias')); await symlink(join(root, 'missing'), join(root, 'broken'));
  const existing = join(root, 'existing'); await writeFile(existing, 'mine');
  let calls = 0;
  const download = new ProjectDownload(store, { git: async () => { calls++; return ''; } });
  assert.throws(() => download.start({ link, path: 'relative' }), /full path/);
  for (const path of [empty, existing, join(root, 'broken'), ...[repo, bare, store.root, store.cacheRoot, join(root, 'alias'), join(root, 'missing')].map(p => join(p, 'new'))]) {
    download.start({ link, path }); await download.finished;
    assert.equal(download.view()?.state, 'failed', path);
    if (path === empty) assert.match(download.view()!.message, /already exists/);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(empty), []);
  assert.equal(await readFile(existing, 'utf8'), 'mine');
  assert.ok((await lstat(join(root, 'broken'))).isSymbolicLink());
  await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(root, 'future') } });
  download.start({ link, path: join(root, 'future') }); await download.finished;
  assert.match(download.view()!.message, /working copies/);
  await gone(join(root, 'future'));
  assert.equal(calls, 0);
});

test('repeated starts share progress and Stop waits for git before removing the partial folder', async t => {
  const { store, root } = await fixture(t);
  const path = join(root, 'download'), ready = Promise.withResolvers<void>(), exit = Promise.withResolvers<void>();
  let calls = 0, aborted = false;
  const download = new ProjectDownload(store, { git: async (args, options) => {
    calls++;
    await writeFile(join(args.at(-1)!, 'partial'), 'unfinished');
    options.onOutput!('Receiving objects: 10%\rFiltering con');
    options.onOutput!('tent:  25% (1/4), private output\r');
    options.signal.addEventListener('abort', () => { aborted = true; });
    ready.resolve(); await exit.promise; throw new Error('private failure');
  } });
  const start = download.start({ link, path });
  assert.equal(download.start({ link, path }).id, start.id);
  assert.throws(() => download.start({ link, path: path + '2' }), /stop it first/);
  await ready.promise;
  assert.equal(download.view()?.message, 'Downloading… Filtering content 25%');
  assert.ok(!JSON.stringify(download.view()).includes(link));
  const stopped = download.stop(start.id);
  assert.ok(aborted && download.running);
  assert.deepEqual(await readdir(path), ['partial']);
  exit.resolve(); await stopped;
  assert.equal(download.view()?.state, 'stopped');
  assert.equal(calls, 1);
  await gone(path);
});

test('a folder that replaced the partial download is left alone', async t => {
  const { store, root } = await fixture(t);
  const path = join(root, 'new');
  const download = new ProjectDownload(store, { git: async () => {
    await rename(path, join(root, 'moved'));
    await mkdir(path);
    await writeFile(join(path, 'mine'), 'keep');
    throw new Error('failed');
  } });
  download.start({ link, path }); await download.finished;
  assert.equal(await readFile(join(path, 'mine'), 'utf8'), 'keep');
  assert.match(download.view()!.message, /left it alone/);
});

test('all output resets the five-minute silence limit, including unrecognised lines and file filtering', async t => {
  const { store, root } = await fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = Promise.withResolvers<Parameters<typeof runLinkGit>[1]>();
  const download = new ProjectDownload(store, { git: async (_, options) => {
    ready.resolve(options);
    return new Promise<string>(resolve => options.signal.addEventListener('abort', () => resolve('')));
  } });
  download.start({ link, path: join(root, 'quiet') });
  const { onOutput, signal } = await ready.promise;
  for (const chunk of ['remote: counting\r', 'Filtering content: 1%\r']) {
    t.mock.timers.tick(299_999);
    onOutput!(chunk);
  }
  t.mock.timers.tick(299_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.ok(signal.aborted);
  t.mock.timers.reset();
  await download.finished;
  assert.match(download.view()!.message, /five minutes/);
});

test('git failures explain the next step without raw output and remove only the new folder', async t => {
  const { store, root } = await fixture(t);
  const path = join(root, 'download'), before = await readdir(root);
  for (const [error, expected] of [
    ['Authentication failed', /code.example.org.*Terminal on this Mac/], ['Host key verification failed', /Verify its host key/],
    ['Repository not found', /Clone button/], ["unable to access 'https://host/authentication.git/': Could not resolve host", /network connection/], ['No space left on device', /Free up space/],
    ['unknown', /Terminal/],
  ] as const) {
    const download = new ProjectDownload(store, { git: async (args, options) => {
      await writeFile(join(args.at(-1)!, 'partial'), 'unfinished');
      options.onOutput!(error + ' private output'); throw new Error('private failure');
    } });
    download.start({ link, path }); await download.finished;
    assert.match(download.view()!.message, expected);
    assert.doesNotMatch(JSON.stringify(download.view()), /private (output|failure)/);
    assert.deepEqual(await readdir(root), before);
  }
});

test('a real local test clone applies the configured file filter, skips hooks and passes the folder check', async t => {
  const { store, root, repo, git } = await fixture(t);
  git('branch', 'another');
  const path = join(root, 'copy'), config = join(root, 'gitconfig'), attributes = join(root, 'attributes');
  await writeFile(attributes, 'base.txt filter=sample\n');
  await writeFile(config, `[core]\n  hooksPath = "${root}"\n  attributesFile = "${attributes}"\n[filter "sample"]\n  smudge = sed s/base/filtered/\n  required = true\n`);
  await writeFile(join(root, 'post-checkout'), '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
  const download = new ProjectDownload(store, { allowLocal: true, git: (args, options) => {
    assert.equal(options.env.GIT_LFS_SKIP_SMUDGE, undefined);
    return runLinkGit(args, { ...options, env: { ...options.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_SYSTEM: '/dev/null' } });
  } });
  download.start({ link: pathToFileURL(repo).href, path });
  await download.finished;
  assert.equal(download.view()?.state, 'done', download.view()?.message ?? 'Missing download status');
  assert.equal(await readFile(join(path, 'base.txt'), 'utf8'), 'filtered\n');
  await gone(join(path, 'hook-ran'));
  assert.doesNotMatch(await readFile(join(path, '.git/config'), 'utf8'), /hooksPath/i);
  assert.match(await readGit(path, 'branch', '--remotes'), /origin\/another/);
  const checked = await repoCheck(path);
  assert.ok(checked.ok);
  assert.equal(checked.suggestion.base, 'main');
});
