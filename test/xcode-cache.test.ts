import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ForemanStore } from '../src/core/store.ts';
import { projectFile, validateProjectInput } from '../src/core/validation.ts';
import { cacheRetryMarker, cacheRetryTracker, simulatorCommand, xcodeCacheItem, xcodeCacheRun } from '../src/worker/xcode-cache.ts';

const project = { id: 'birds', name: 'Birds', agent: 'codex' as const, base: 'main', checks: [], setup: '', subdir: '', rules: '', repo: '/example' };
async function temporaryStore(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'foreman xcode-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return new ForemanStore(root);
}

test('existing projects default to a per-project simulator cache and include the inherited configuration', async t => {
  const store = await temporaryStore(t);
  const env = { XCODE_XCCONFIG_FILE: 'existing config.xcconfig' };
  for (const id of ['birds', 'atlas']) {
    const run = await xcodeCacheRun(store, { ...project, id }, 'true', env, true, store.root);
    const folder = await store.path('cache', 'xcode-cas', id);
    assert.equal(run.env.XCODE_XCCONFIG_FILE, join(folder, 'foreman.xcconfig'));
    const contents = await readFile(run.env.XCODE_XCCONFIG_FILE!, 'utf8');
    assert.ok(contents.startsWith(`#include "${join(store.root, env.XCODE_XCCONFIG_FILE)}"\n`));
    assert.ok(contents.includes('COMPILATION_CACHE_ENABLE_CACHING[sdk=iphonesimulator*] = YES'));
    assert.ok(contents.includes(`COMPILATION_CACHE_CAS_PATH[sdk=iphonesimulator*] = ${join(folder, 'cas')}`));
    run.release?.();
  }
});

test('the cache switch accepts only booleans and respects disabled, non-simulator and explicitly configured commands', async t => {
  const store = await temporaryStore(t);
  const invalid = { ...project, xcode_cache: 'off' };
  assert.throws(() => validateProjectInput(invalid as unknown as typeof project), /cache/i);
  assert.throws(() => projectFile(invalid), /cache/i);
  const env = { XCODE_XCCONFIG_FILE: 'original' };
  for (const [enabled, sim, command] of [[false, true, 'true'], [true, false, 'true'], [true, true, 'build -xcconfig mine'], [true, true, 'XCODE_XCCONFIG_FILE=mine build']] as const) {
    const run = await xcodeCacheRun(store, { ...project, xcode_cache: enabled }, command, env, sim, store.root);
    assert.equal(run.command, command);
    assert.equal(run.env, env);
    assert.equal(Boolean(run.reason), enabled && sim);
  }
});

test('only a failed Xcode build retries once with its original environment and exit status', async t => {
  const store = await temporaryStore(t);
  const failed = '** BUILD FAILED **';
  const cacheFault = 'error: CAS error encountered during compilation: corrupt object';
  const cases = [
    [`/src/App/View.swift:12:5: error: cannot find 'foo' in scope\n${failed}`, false],
    [`${cacheFault}\n${failed}`, true],
    [`${cacheFault}\n/src/App/View.swift:12:5: error: invalid expression\n${failed}`, false],
    [`${cacheFault}\n/src/App/View.swift:12: error: invalid expression\n${failed}`, false],
    ['launch failed', false],
  ] as const;
  for (const original of [undefined, 'original.xcconfig']) {
    for (const [message, retry] of cases) {
      const script = join(store.root, 'stand-in.sh');
      await writeFile(script, [
        "echo attempt",
        `case "$XCODE_XCCONFIG_FILE" in */foreman.xcconfig) cat >&2 <<'LOG'\n${message}\nLOG\nexit 65;; esac`,
        'echo "restored=${XCODE_XCCONFIG_FILE-unset}"',
      ].join('\n'));
      const run = await xcodeCacheRun(store, project, '/bin/sh stand-in.sh', { XCODE_XCCONFIG_FILE: original }, true, store.root);
      const result = spawnSync('/bin/sh', ['-c', run.command], { cwd: store.root, env: run.env, encoding: 'utf8' });
      assert.equal(result.status, retry ? 0 : 65, result.stdout + result.stderr);
      assert.equal(result.stdout.split(cacheRetryMarker).length - 1, Number(retry));
      assert.equal(result.stdout.split('attempt\n').length - 1, retry ? 2 : 1);
      if (retry) assert.ok(result.stdout.includes('restored=' + (original ?? 'unset')));
      run.release?.();
    }
  }
});

test('storage protects a live cache, allows manual cleanup below 10 GB and sweeps at the cap', async t => {
  const store = await temporaryStore(t);
  const run = await xcodeCacheRun(store, project, 'true', {}, true, store.root);
  const folder = dirname(run.env.XCODE_XCCONFIG_FILE!);
  assert.equal((await xcodeCacheItem(store, project.id))?.clean, undefined);
  run.release?.();
  const small = await xcodeCacheItem(store, project.id);
  assert.equal(small?.manual, true);
  assert.ok(small?.clean);
  const full = await xcodeCacheItem(store, project.id, async () => 10e9);
  assert.equal(full?.manual, false);
  await writeFile(join(folder, 'in-use'), String(process.pid));
  assert.equal((await xcodeCacheItem(store, project.id))?.clean, undefined);
  assert.deepEqual(await full!.clean!(), []);
  await rm(join(folder, 'in-use'));
  assert.equal((await full!.clean!())[0].path, folder);
  assert.equal(await xcodeCacheItem(store, project.id), undefined);
});

test('a successful retry clears the CAS once, even before the command exits', async t => {
  const store = await temporaryStore(t), cas = await store.path('cache', 'xcode-cas', project.id, 'cas');
  assert.equal(await simulatorCommand('expo run:ios --device X', project, store.root), false);
  const target = { name: 'iPhone', full: 'expo run:ios --device "iPhone"' };
  const configured = { ...project, try: [target] };
  assert.equal(await simulatorCommand(target.full, configured, store.root), true);
  assert.equal(await simulatorCommand("xcodebuild -destination 'platform=iOS,id=123'", configured, store.root), false);
  assert.equal(await simulatorCommand("xcodebuild -destination 'platform=iOS Simulator,name=iPhone'", configured, store.root), true);
  const warnings: string[] = [];
  store.changes.on('warning', warning => warnings.push(String(warning)));
  for (const success of ['** BUILD SUCCEEDED **', '› \x1b[1mBuild\x1b[0m Succeeded (1.2s)', '', undefined]) {
    await mkdir(cas, { recursive: true });
    const events: string[] = [];
    const tracker = cacheRetryTracker(store, project.id, async text => { events.push(text); });
    tracker.feed('** BUILD SUCCEEDED **\n' + cacheRetryMarker.slice(0, 30));
    assert.equal(tracker.retriedAt, undefined);
    tracker.feed(cacheRetryMarker.slice(30) + '\n');
    assert.ok(tracker.retriedAt);
    if (success) {
      tracker.feed(success.slice(0, 8));
      await tracker.feed(success.slice(8) + '\n');
      assert.deepEqual(warnings, []);
      await assert.rejects(lstat(cas), { code: 'ENOENT' });
      assert.equal(events.length, 1);
      await mkdir(cas);
    }
    await tracker.finish(success === '' ? 0 : 1);
    assert.deepEqual(events, [cacheRetryMarker + (success === undefined ? '' : " That build worked, so Foreman cleared this project's compilation cache.")]);
    if (success === '') await assert.rejects(lstat(cas), { code: 'ENOENT' });
    else assert.ok((await lstat(cas)).isDirectory());
  }
});
