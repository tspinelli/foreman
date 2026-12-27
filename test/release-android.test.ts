import './process-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { md } from '../src/ui/view-helpers.js';
import { ForemanStore } from '../src/core/index.ts';
import { saveAndroidConnection } from '../src/server/release-android-routes.ts';
import { androidConnection, androidConnectionView } from '../src/worker/release-android.ts';
import { checkPlay, uploadToPlay } from '../src/worker/release-android-play.ts';
import { bundleIdentity } from '../src/worker/release-android-bundle.ts';
import { ReleaseManager } from '../src/worker/release.ts';
import type { Jira } from '../src/integrations/jira.ts';

function varint(value: number) {
  const bytes = [];
  while (value > 127) { bytes.push(value % 128 + 128); value = Math.floor(value / 128); }
  return Buffer.from([...bytes, value]);
}

function pb(id: number, value: string | Buffer | number) {
  if (typeof value === 'number') return Buffer.concat([varint(id * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(id * 8 + 2), varint(bytes.length), bytes]);
}

const app = 'com.foreman.trial';
const ns = 'http://schemas.android.com/apk/res/android';

function manifest(code: number) {
  const attr = (name: string, value: string, namespace = '', compiled = Buffer.alloc(0)) =>
    pb(4, Buffer.concat([pb(1, namespace), pb(2, name), pb(3, value), ...(compiled.length ? [pb(6, compiled)] : [])]));
  return pb(1, Buffer.concat([pb(3, 'manifest'), attr('package', app), attr('versionName', '', ns, pb(2, pb(1, '1.2.3'))),
    attr('versionCode', '999', ns, pb(7, pb(6, code)))]));
}

test('Android bundle verification reads the compiled manifest values', () => {
  assert.deepEqual(bundleIdentity(manifest(258)), { app, code: 258, version: '1.2.3' });
  assert.equal(bundleIdentity(pb(1, pb(3, 'other'))), undefined);
});

test('Play upload sends exactly the reviewed text to the internal track', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' } });
  const key = { email: 'play@example.iam.gserviceaccount.com', private_key: privateKey };
  const bundle = import.meta.filename;
  const notes = '\n  A reviewed note 🐦\n\n';
  const calls: string[] = [];
  const fake: typeof fetch = async (url, request) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === '/token') return Response.json({ access_token: 'fixture-access' });
    if (path.endsWith('/edits')) return Response.json({ id: 'check' });
    if (path.endsWith('/bundles')) {
      assert.ok(request?.body instanceof Blob && request.body.size > 0);
      return Response.json({ versionCode: 7 });
    }
    if (path.endsWith('/tracks/internal')) {
      assert.deepEqual(JSON.parse(String(request?.body)), { track: 'internal', releases: [{
        versionCodes: ['7'], status: 'completed', releaseNotes: [{ language: 'en-US', text: notes }],
      }] });
    }
    return Response.json({});
  };
  const signal = AbortSignal.timeout(5000);
  assert.deepEqual(await checkPlay(key, app, signal, fake), { status: 'ready' });
  assert.match(calls.at(-1)!, /edits\/check$/);
  assert.equal(await uploadToPlay(key, app, bundle, 7, notes, signal, fake), 'uploaded');
  assert.match(calls.at(-1)!, /edits\/check:commit$/);
});

test('Android notes inherit the reviewed iOS notes again after a cut or batch change', async () => {
  const notes = { value: '', oninput() {} }, cut = { onclick: async () => {}, disabled: false }, count = { textContent: '' };
  const controls = new Map<string, unknown>([['#android-release-notes', notes], ['[data-android-cut]', cut], ['#android-notes-count', count]]);
  const host = { isConnected: true, querySelector: (selector: string) => controls.get(selector) };
  const sent: string[] = [];
  const context = createContext({
    document: { getElementById: () => ({}) }, md, esc: (text: string) => text, releaseStepper: () => '',
    patch(el: unknown, html: string) {
      if (el === host) notes.value = /<textarea[^>]+>\n([\s\S]*?)<\/textarea>/.exec(html)?.[1] ?? '';
    },
    api: async (url: string, options: { body: { notes: string } }) => {
      if (url.endsWith('/check')) return { canCut: true, canUpload: true, items: [] };
      sent.push(options.body.notes);
    },
  });
  for (const file of ['page-release-android.js', 'page-release.js']) {
    const source = await readFile(new URL('../src/ui/' + file, import.meta.url), 'utf8');
    runInContext(source.replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, ''), context);
  }
  Object.assign(context, { host });
  const page = runInContext('release', context);
  context.current = page;
  Object.assign(page, { p: 'trial', batch: 'released', data: { waiting: [], state: { ok: true, notes: 'Reviewed for iOS' } }, refresh: async () => {} });
  page.paintAndroid = runInContext('mountAndroidRelease(host, release)', context);
  await new Promise(resolve => setImmediate(resolve));
  page.paint();
  assert.equal(notes.value, 'Reviewed for iOS');
  page.data.android_state = { ok: true, finished: 'previous' };
  page.paint();
  notes.value = 'Android-only edit';
  notes.oninput();
  page.paint();
  assert.equal(notes.value, 'Android-only edit');
  for (const result of ['Gradle failed', 'You stopped this.']) {
    await cut.onclick();
    page.data.android_state = { running: true, notes: sent.at(-1) };
    page.paint();
    page.data.android_state = { running: false, ok: false, finished: result, result };
    page.paint();
    assert.equal(notes.value, 'Android-only edit');
  }
  await cut.onclick();
  assert.deepEqual(sent, ['Android-only edit', 'Android-only edit', 'Android-only edit']);
  page.data.android_state = { running: false, ok: true, finished: 'latest' };
  page.paint();
  assert.equal(notes.value, 'Reviewed for iOS');
  notes.value = 'Edit for the old batch';
  notes.oninput();
  page.batch = 'new tasks';
  page.data.waiting = [{ title: 'Next change' }];
  page.paint();
  assert.equal(notes.value, '- Next change');
});

test('Android Cut stays disabled until the required items are present', async () => {
  const source = await readFile(new URL('../src/ui/page-release-android.js', import.meta.url), 'utf8');
  for (const canCut of [false, true]) {
    let html = '';
    const context = createContext({
      host: { isConnected: true, querySelector: () => null }, page: { p: 'trial', data: {} },
      esc: (text: string) => text, releaseStepper: () => '', patch: (_: unknown, next: string) => { html = next; },
      api: async () => ({ canCut, canUpload: false, items: [] }),
    });
    runInContext(source.replace(/^import [\s\S]*?;\n/gm, '').replace(/^export /gm, ''), context);
    runInContext('mountAndroidRelease(host, page)', context);
    await new Promise(resolve => setImmediate(resolve));
    const button = /<button[^>]*data-android-cut[^>]*>/.exec(html)?.[0];
    assert.ok(button, 'The Cut button is missing.');
    assert.equal(/\bdisabled\b/.test(button), !canCut);
  }
});

test('Android setup, exact internal notes, signing reservations and iOS isolation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-release-android-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'origin'), java = join(root, 'java'), sdk = join(root, 'sdk');
  const keyPath = join(root, 'dummy-upload.fixture');
  const mode = join(root, 'mode'), storePass = 'fixture-store-pass', keyPass = 'fixture-key-pass';
  const put = async (file: string, text: string | Buffer, permissions = 0o644) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text, { mode: permissions });
  };
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git('config', 'user.name', 'Foreman Test'); git('config', 'user.email', 'test@example.invalid');
  const gradle = (id: string) => `android {
  defaultConfig {
    applicationId '${id}'
    versionCode 1
    versionName 'old'
  }
}
`;
  await put(join(repo, 'BUILD'), '8\n');
  await put(join(repo, 'android/app/build.gradle'), gradle('com.anonymous.birdapp'));
  await put(join(repo, 'ios/Trial/Info.plist'), '<key>CFBundleShortVersionString</key><string>$(MARKETING_VERSION)</string>');
  await put(join(repo, 'ios/TrialTests/Info.plist'), '<key>CFBundleShortVersionString</key><string>1.0</string>');
  await put(join(repo, 'ios/Widgets/Info.plist'), '<key>CFBundleShortVersionString</key><string>0.9</string>');
  await put(join(repo, 'ios/Trial.xcodeproj/project.pbxproj'), `{
    objects = {
      APP = { isa = PBXNativeTarget; productType = "com.apple.product-type.application"; buildConfigurationList = APP_CONF; };
      APP_CONF = { buildConfigurations = (DEBUG, RELEASE); defaultConfigurationName = Debug; };
      DEBUG = { name = Debug; buildSettings = { INFOPLIST_FILE = Trial/Info.plist; MARKETING_VERSION = 8.0; }; };
      RELEASE = { name = Release; buildSettings = { INFOPLIST_FILE = Trial/Info.plist; MARKETING_VERSION = "1.2.3"; }; };
      EXTENSION = { isa = PBXNativeTarget; productType = "com.apple.product-type.app-extension"; buildConfigurationList = EXT_CONF; };
      EXT_CONF = { buildConfigurations = (EXT_RELEASE); };
      EXT_RELEASE = { name = Release; buildSettings = { INFOPLIST_FILE = Widgets/Info.plist; MARKETING_VERSION = 0.9; }; };
    };
    rootObject = PROJECT;
  }`);
  await put(join(repo, '.gitignore'), 'android/app/build/\n');
  await put(join(repo, 'android/gradlew'), `#!/bin/sh
set -eu
test "$1 $2" = '--no-daemon bundleRelease'
test "$SENTRY_DISABLE_AUTO_UPLOAD" = true
test -z "\${FOREMAN_STORE_PASSWORD:-}\${FOREMAN_KEY_PASSWORD:-}"
if env | /usr/bin/grep -F -e '${keyPath}' -e '${storePass}' -e '${keyPass}'; then exit 1; fi
if [ "$(/bin/cat '${mode}')" = gradle-fails ]; then exit 1; fi
code=$(/usr/bin/awk '/versionCode/ { print $2 }' app/build.gradle)
base=app/build/outputs/bundle/release
mkdir -p "$base/base/manifest" "$base/META-INF"
cp '${root}/manifest-'"$code" "$base/base/manifest/AndroidManifest.xml"
printf debug > "$base/META-INF/DEBUG.SF"
(cd "$base" && /usr/bin/zip -q app-release.aab base/manifest/AndroidManifest.xml META-INF/DEBUG.SF)
echo 'Gradle fixture built the bundle'
`, 0o755);
  const commit = (parent?: string) => {
    git('add', '.');
    const tip = git('commit-tree', git('write-tree'), '-m', 'Fixture', ...(parent ? ['-p', parent] : []));
    git('update-ref', 'refs/heads/main', tip);
    return tip;
  };
  const base = commit();
  git('clone', '-q', '--bare', '.', remote);
  git('remote', 'add', 'origin', remote);
  git('fetch', '-q', 'origin');
  for (const code of [2, 3, 4, 5]) await put(join(root, 'manifest-' + code), manifest(code));
  await put(keyPath, 'dummy upload keystore');
  await put(join(java, 'bin/java'), '#!/bin/sh\nexit 0\n', 0o755);
  const passwords = `test "$FOREMAN_STORE_PASSWORD" = '${storePass}' && test "$FOREMAN_KEY_PASSWORD" = '${keyPass}'`;
  await put(join(java, 'bin/keytool'), `#!/bin/sh\n${passwords}\n`, 0o755);
  await put(join(java, 'bin/jarsigner'), `#!/bin/sh
set -eu
case "$1" in -verify) echo 'jar verified.'; exit 0;; esac
${passwords}
echo "$FOREMAN_STORE_PASSWORD $FOREMAN_KEY_PASSWORD"
test "$(/bin/cat '${mode}')" != sign-fails
! /usr/bin/unzip -Z1 "$9" | /usr/bin/grep -F DEBUG.SF
`, 0o755);
  await mkdir(sdk);
  const previousEnv = { FOREMAN_WORKER: process.env.FOREMAN_WORKER, ANDROID_HOME: process.env.ANDROID_HOME, JAVA_HOME: process.env.JAVA_HOME };
  Object.assign(process.env, { FOREMAN_WORKER: 'off', ANDROID_HOME: sdk, JAVA_HOME: java });
  t.after(() => { for (const [key, value] of Object.entries(previousEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  await store.writeSettings({ ...await store.readSettings(), worker: { worktree_root: join(root, 'worktrees') } });
  await store.writeProject({ id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex', rules: '', release: 'true' });
  let jiraCalls = 0;
  const releases = new ReleaseManager(store, { syncDone: async () => { jiraCalls++; } } as unknown as Jira);
  t.after(async () => { await releases.close(); store.close(); });
  const ios = { running: false, since: '2026-01-01T00:00:00Z', build: '8', tasks: [], output: '', ok: true };
  const iosFile = await store.path('projects', 'trial', 'release.json');
  await put(iosFile, JSON.stringify(ios));
  const task = await store.createTask('trial', { title: 'Wait for iOS', request: 'Keep waiting', jira_key: 'TEST-1' },
    record => ({ ...record, state: 'done', landed_commit: base }));

  const status = () => releases.androidView('trial', true);
  const cut = (notes = '') => releases.start('trial', notes, undefined, true);
  const missing = (await status())!;
  assert.equal(missing.canCut, false);
  assert.equal(missing.canUpload, false);
  assert.equal(missing.version, '1.2.3');
  assert.deepEqual(missing.items.filter(item => !item.ready).map(item => item.id), ['app', 'upload', 'play-key', 'play-app']);
  assert.match(missing.items.find(item => item.id === 'play-app')!.detail!, /Create the app in Play Console/);
  await assert.rejects(cut(), /still uses com\.anonymous\.birdapp/);

  await put(join(repo, 'android/app/build.gradle'), gradle(app));
  const head = commit(base);
  git('update-ref', 'refs/remotes/origin/main', head);
  execFileSync('git', ['--git-dir', remote, 'fetch', '-q', repo, 'main:main']);
  await assert.rejects(saveAndroidConnection(store, 'trial', { path: keyPath, alias: 'upload', store_password: 'wrong', key_password: keyPass }), /could not open/);
  assert.equal(await androidConnection(store, 'trial'), undefined);
  assert.equal((await status())?.canCut, false);
  await assert.rejects(cut(), /Add your upload keystore/);
  const saved = await saveAndroidConnection(store, 'trial', { path: keyPath, alias: 'upload', store_password: storePass, key_password: keyPass });
  assert.deepEqual(saved, { path: keyPath, alias: 'upload', store_password_set: true, key_password_set: true, play_email: '' });
  assert.equal((await stat(await store.path('secrets.json'))).mode & 0o777, 0o600);
  git('update-ref', 'refs/remotes/origin/main', base);
  assert.equal((await status())?.canCut, false);
  await assert.rejects(cut(), /still uses com\.anonymous\.birdapp/);
  git('update-ref', 'refs/remotes/origin/main', head);
  assert.equal((await status())?.canCut, true);
  assert.equal((await status())?.canUpload, false);

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' } });
  const playFile = JSON.stringify({ type: 'service_account', client_email: 'test@example.iam.gserviceaccount.com', private_key: privateKey });
  await saveAndroidConnection(store, 'trial', { play_file: playFile });
  assert.equal(androidConnectionView(await androidConnection(store, 'trial')).play_email, 'test@example.iam.gserviceaccount.com');

  let play = 'missing', playNotes: unknown, trackUpdates = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, input: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/token') return Response.json({ access_token: 'fixture-auth' });
    if (path.endsWith('/edits')) {
      if (play === 'missing') return Response.json({}, { status: 404 });
      if (play === 'offline') throw new Error('fixture network unavailable');
      return Response.json({ id: 'temporary' });
    }
    if (path.endsWith('/bundles')) {
      if (play === 'reject-upload') return Response.json({ error: { message: 'fixture-auth' } }, { status: 403 });
      return Response.json({ versionCode: 4 });
    }
    if (path.endsWith('/tracks/internal') && input.method === 'PUT') {
      const { releases } = JSON.parse(String(input.body));
      playNotes = releases[0].releaseNotes;
      if (++trackUpdates === 1 && play === 'draft') return Response.json({ error: { message: 'Only draft releases may be created on draft app.' } }, { status: 400 });
      return Response.json({});
    }
    assert.ok(path.endsWith('/temporary') && input.method === 'DELETE' || path.endsWith(':commit') && input.method === 'POST');
    return Response.json({});
  });
  assert.match((await status())!.items.find(item => item.id === 'play-app')!.detail!, /Create the app/);
  play = 'offline';
  assert.match((await status())!.items.find(item => item.id === 'play-app')!.detail!, /could not check/);

  const run = async (behavior: string, notes = '') => {
    await put(mode, behavior);
    await cut(notes);
    const deadline = Date.now() + 30000;
    while (releases.alive && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(releases.alive, false);
    return (await releases.view('trial')).android_state!;
  };
  assert.equal((await run('gradle-fails')).ok, false);
  assert.equal((await status())?.code, 2);
  const failedSign = await run('sign-fails');
  assert.equal(failedSign.ok, false);
  assert.equal(failedSign.android?.code, 2);
  assert.ok(!JSON.stringify(failedSign).includes(storePass));
  assert.equal((await status())?.code, 3);
  const downloaded = await run('success');
  assert.equal(downloaded.ok, true, downloaded.result ?? 'The Android download build failed.');
  assert.equal(downloaded.android?.artifact?.code, 3);
  assert.match(downloaded.result!, /Play upload skipped.*could not check/);
  assert.match(downloaded.output, /Play upload skipped.*could not check/);
  const playStage = async () => (await releases.view('trial')).android_progress?.stages.find(stage => stage.name === 'Play')?.state;
  assert.equal(await playStage(), 'skipped');
  const first = await releases.androidArtifact('trial');
  assert.equal((await stat(first.file)).isFile(), true);

  play = 'draft';
  assert.equal((await status())?.canUpload, true);
  await assert.rejects(cut('x'.repeat(501)), /500 characters/);
  const exact = '\n  Share photos 🐦\n\n';
  const uploaded = await run('success', exact);
  assert.equal(uploaded.ok, true, uploaded.result ?? 'The Android Play build failed.');
  assert.equal(uploaded.android?.play, 'draft');
  assert.equal(await playStage(), 'done');
  assert.deepEqual(playNotes, [{ language: 'en-US', text: exact }]);
  assert.equal(trackUpdates, 2);
  assert.equal((await status())?.code, 5);
  assert.equal((await releases.androidArtifact('trial')).name, 'trial-android-4.aab');
  await assert.rejects(stat(first.file), { code: 'ENOENT' });
  const escapedKey = JSON.stringify(privateKey).slice(1, -1);
  const record = JSON.stringify(uploaded);
  for (const value of [storePass, keyPass, keyPath, 'fixture-auth', escapedKey]) assert.ok(!record.includes(value));
  const agentData = JSON.stringify(await store.getProject('trial')) + JSON.stringify(await store.listTasks('trial'));
  for (const value of [storePass, keyPass, keyPath, escapedKey]) assert.ok(!agentData.includes(value));
  assert.equal(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'origin/main'), 'android/app/build.gradle');
  assert.match(git('show', 'origin/main:android/app/build.gradle'), /versionCode 4\n\s*versionName '1\.2\.3'/);
  play = 'reject-upload';
  const rejected = await run('success', exact);
  assert.match(rejected.result!, /Play upload failed/);
  assert.match(rejected.output, /Play upload failed\. Google returned HTTP 403/);
  assert.doesNotMatch(rejected.output, /fixture-auth/);
  assert.equal(await playStage(), 'failed');
  assert.equal((await releases.androidArtifact('trial')).name, 'trial-android-5.aab');
  assert.equal(await readFile(iosFile, 'utf8'), JSON.stringify(ios));
  const view = await releases.view('trial');
  assert.equal(view.next_build, '9');
  assert.deepEqual(view.waiting.map(row => row.id), [task.id]);
  assert.equal(jiraCalls, 0);

  await t.test('Android Cut stops before resetting an unpushed version commit', async () => {
    const copy = await store.path('cache', 'android-release-copies', 'trial');
    const file = join(copy, 'android/app/build.gradle');
    await put(file, (await readFile(file, 'utf8')).replace('versionCode 5', 'versionCode 6'));
    git('-C', copy, 'commit', '-qam', 'Android build 6');
    const pending = git('-C', copy, 'rev-parse', 'HEAD');
    const stopped = await run('success');
    assert.equal(stopped.ok, false);
    assert.match(stopped.result!, /Push the Android version commit/);
    assert.equal(stopped.commit, pending);
    assert.equal(git('-C', copy, 'rev-parse', 'HEAD'), pending);
    await assert.rejects(cut(), /Push it first/);
  });
});
