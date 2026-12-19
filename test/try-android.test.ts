import './process-fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { ForemanStore } from '../src/core/store.ts';
import type { TaskEvent } from '../src/core/types.ts';
import { baseTryState } from '../src/server/features.ts';
import { projectPreparation } from '../src/server/setup.ts';
import { acquireBuildSlot, buildBlockerKind, heavyLane, queueBuild, type BuildRelease } from '../src/worker/build-queue.ts';
import { androidCommand, androidProject, androidTools, bootAndroid, checkAndroidBuild, parseAndroidDevices, stopAndroid } from '../src/worker/try-android.ts';
import { ps } from '../src/worker/command.ts';
import { buildDirectory } from '../src/worker/preparation.ts';
import { buildIssueCounter } from '../src/worker/try-progress.ts';
import { TryManager } from '../src/worker/try.ts';

async function folder(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-try-android-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function program(path: string, commands: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '#!/bin/sh\n' + commands + '\n', { mode: 0o755 });
}

const fakeAdb = `case "$*" in
  devices) printf 'List of devices attached\\nemulator-5554\\tdevice\\nphone\\tdevice\\nemulator-5556\\toffline\\n' ;;
  '-s emulator-5554 emu avd name') printf 'Pixel_9_Pro\\nOK\\n' ;;
  '-s emulator-5556 emu avd name') printf 'Tablet\\nOK\\n' ;;
  '-s emulator-5554 shell getprop sys.boot_completed') printf '1\\n' ;;
  *) exit 1 ;;
esac`;

test('Android tools use the configured SDK order and identify open AVDs without offering phones', async t => {
  const home = await folder(t);
  const fallback = join(home, 'Library/Android/sdk'), primary = join(home, 'first'), secondary = join(home, 'second');
  const java = join(home, 'jdk');
  await program(join(java, 'bin/java'), 'exit 0');
  for (const sdk of [primary, secondary, fallback]) {
    await program(join(sdk, 'platform-tools/adb'), fakeAdb);
    await program(join(sdk, 'emulator/emulator'), 'printf "Pixel_9_Pro\\nTablet\\nFold\\n"');
  }
  const env = { JAVA_HOME: java, ANDROID_HOME: primary, ANDROID_SDK_ROOT: secondary, API_KEY: 'fake' };
  const tools = await androidTools(env, home);
  if (!tools.devices) assert.fail(tools.reason);
  assert.equal(tools.env?.ANDROID_HOME, primary);
  assert.equal(tools.env?.ANDROID_SDK_ROOT, primary);
  assert.equal(tools.env?.JAVA_HOME, java);
  assert.equal(tools.env?.API_KEY, undefined);
  assert.deepEqual(tools.devices, [{ name: 'Pixel_9_Pro', serial: 'emulator-5554' },
    { name: 'Tablet', serial: 'emulator-5556' }, { name: 'Fold', serial: undefined }]);
  const attached: Parameters<typeof stopAndroid>[0][] = [];
  assert.equal(await bootAndroid(tools, 'Pixel_9_Pro', home, join(home, 'try.log'),
    AbortSignal.timeout(3000), async run => { attached.push(run); }, async () => {}), 'emulator-5554');
  assert.deepEqual(attached, [{ name: 'Pixel_9_Pro', serial: 'emulator-5554' }]);
  assert.deepEqual(parseAndroidDevices('emulator-5554 device\r\nusb-phone device\r\nemulator-5556 offline'), ['emulator-5554', 'emulator-5556']);
  assert.equal((await androidTools({ ...env, ANDROID_HOME: join(home, 'missing') }, home)).env?.ANDROID_HOME, secondary);
  assert.equal((await androidTools({ JAVA_HOME: java }, home)).env?.ANDROID_HOME, fallback);
});

test('Android availability explains missing SDK, adb, emulator, Java and virtual device', async t => {
  const home = await folder(t);
  const sdk = join(home, 'Library/Android/sdk'), java = join(home, 'jdk');
  const emulator = join(sdk, 'emulator/emulator'), javaHome = join(home, 'java_home');
  await program(javaHome, 'exit 1');
  for (const [reason, setup] of [
    [/Install the Android SDK/, async () => {}],
    [/Install Android SDK Platform-Tools/, () => mkdir(sdk, { recursive: true })],
    [/Install Android Emulator/, () => program(join(sdk, 'platform-tools/adb'), fakeAdb)],
    [/Install a Java 17 JDK/, () => program(emulator, 'exit 0')],
    [/Add an Android virtual device/, () => program(join(java, 'bin/java'), 'exit 0')],
  ] as const) {
    await setup();
    const status = await androidTools({ JAVA_HOME: java }, home, undefined, javaHome);
    assert.match(status.reason!, reason);
    assert.equal(status.devices, undefined);
  }
  await writeFile(javaHome, `#!/bin/sh\n[ "$*" = '-F -v 17' ] && printf '%s\\n' '${java}'\n`);
  await writeFile(emulator, '#!/bin/sh\nprintf "Fold\\n"\n');
  assert.equal((await androidTools({}, home, undefined, javaHome)).env?.JAVA_HOME, java);
});

test('Android commands resolve wrappers and use the chosen serial and the run’s Metro port', async t => {
  const cwd = await folder(t);
  await writeFile(join(cwd, 'app.json'), JSON.stringify({ expo: { platforms: ['ios'] } }));
  assert.equal(await androidProject(cwd), undefined);
  await writeFile(join(cwd, 'app.json'), JSON.stringify({ expo: { platforms: ['android'] } }));
  const managed = (await androidProject(cwd))!;
  assert.equal(managed.command, 'expo run:android');
  await checkAndroidBuild(cwd, managed);
  await writeFile(join(cwd, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: 'eas' } }));
  assert.match((await androidProject(cwd))!.reason!, /Remove the Expo build cache provider/);
  await writeFile(join(cwd, 'app.json'), JSON.stringify({ expo: { platforms: ['ios'] } }));
  await mkdir(join(cwd, 'android'));
  await writeFile(join(cwd, 'justfile'), 'android:\n  npm run android\n');
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ scripts: { android: 'expo run:android --port 8081 --device Old_AVD --variant debug' } }));
  const expo = (await androidProject(cwd, 'just android'))!;
  assert.deepEqual(await androidProject(cwd), expo);
  assert.equal(androidCommand(expo, 41329, 'Pixel_9_Pro', 'emulator-5554'), "npx --no-install expo run:android --variant debug --port 41329 --device 'Pixel_9_Pro'");
  await assert.rejects(checkAndroidBuild(cwd, expo), /gradlew.*settings.gradle.*build.gradle/);
  const custom = (await androidProject(cwd, 'just build-android {port} {device}'))!;
  await checkAndroidBuild(cwd, custom);
  await program(join(cwd, 'android/gradlew'), 'exit 0');
  await writeFile(join(cwd, 'android/settings.gradle.kts'), '// settings');
  await writeFile(join(cwd, 'android/build.gradle'), '// build');
  await checkAndroidBuild(cwd, expo);
  const native = (await androidProject(cwd, 'react-native run-android'))!;
  assert.match(androidCommand(native, 41999, 'Tablet', 'emulator-5556'), /react-native start --port 41999 &[\s\S]*run-android --port 41999 --deviceId 'emulator-5556' --no-packager/);
  assert.equal(androidCommand(custom, 45671, 'Tablet', 'emulator-5556'), 'just build-android 45671 emulator-5556');
  assert.match((await androidProject(cwd, 'expo start --android'))!.reason!, /\{port\} and \{device\}/);
});

test('Android-only projects offer main-branch Try it and save or clear the detected command override', async t => {
  const root = await folder(t);
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: repo, encoding: 'utf8' }).trim();
  await writeFile(join(repo, 'app.json'), JSON.stringify({ expo: { platforms: ['android'] } }));
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { android: 'expo run:android --variant demoDebug' } }));
  git('add', '.');
  git('update-ref', 'refs/heads/main', git('commit-tree', git('write-tree'), '-m', 'Base'));
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  t.after(() => store.close());
  const project = await store.saveProject({ name: 'Android only', repo, base: 'main' });
  const state = await baseTryState(store, project);
  assert.deepEqual(state.targets, ['Android emulator']);
  assert.equal(state.branch, 'main');
  await store.saveProject({ android_command: '  ./test-build {port} {device}  ' }, project.id);
  const saved = await store.getProject(project.id);
  assert.equal(saved.android_command, './test-build {port} {device}');
  assert.equal((await androidProject(repo, saved.android_command))?.command, saved.android_command);
  assert.equal((await projectPreparation(store, project.id)).android_command, 'expo run:android --variant demoDebug');
  await assert.rejects(store.saveProject({ android_command: 'first\nsecond' }, project.id), /Enter the Android command on one line/);
  assert.equal((await store.getProject(project.id)).android_command, saved.android_command);
  await store.saveProject({ android_command: '  ' }, project.id);
  assert.equal((await store.getProject(project.id)).android_command, undefined);
});

test('Android Try it queues behind an owner build and keeps landing tests waiting', async t => {
  const root = await folder(t);
  const repo = join(root, 'repo'), sdk = join(root, 'sdk'), java = join(root, 'jdk');
  const booted = join(root, 'emulator-started');
  await mkdir(repo);
  await writeFile(join(repo, 'app.json'), '{"expo":{"platforms":["android"]}}');
  await program(join(sdk, 'platform-tools/adb'), 'printf "List of devices attached\\n"');
  await program(join(sdk, 'emulator/emulator'), `if [ "$1" = -list-avds ]; then echo Pixel_9_Pro; else touch '${booted}'; exit 1; fi`);
  await program(join(java, 'bin/java'), 'exit 0');
  const original = { ANDROID_HOME: process.env.ANDROID_HOME, JAVA_HOME: process.env.JAVA_HOME };
  Object.assign(process.env, { ANDROID_HOME: sdk, JAVA_HOME: java });
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  const manager = new TryManager(store);
  const signal = AbortSignal.timeout(10_000);
  const resume = Promise.withResolvers<void>();
  const project = await store.writeProject({ id: 'android', name: 'Android', repo, subdir: '', setup: '', checks: [], agent: 'codex', rules: '' });
  const task = await store.createTask(project.id, { title: 'Try Android', request: '' },
    task => ({ ...task, state: 'ready', worktree: repo }));
  const appendEvent = store.appendEvent.bind(store);
  t.mock.method(store, 'appendEvent', async (id: string, event: TaskEvent) => {
    if (id === task.id && event.text === "Preparing this task's copy.") await resume.promise;
    return appendEvent(id, event);
  });
  const shadow = { store, project: project.id, kind: 'build' as const };
  let owner: BuildRelease | undefined;
  let landingDone: Promise<void> | undefined;
  const closed = async () => {
    const done = manager.close();
    resume.resolve();
    await done;
  };
  const until = async (check: () => Promise<boolean>) => {
    while (!await check()) await pause(20, undefined, { signal });
  };
  try {
    owner = await acquireBuildSlot('owner-0001', signal, undefined, {
      shadow, kind: 'try-owner', label: 'a build for owner-0001', resource: await buildDirectory(store, project),
    });
    const started = await manager.start(task.id, { android: 'Pixel_9_Pro' });
    assert.equal(started.trying?.mode, 'full');
    await until(async () => {
      const run = (await store.getTask(task.id)).trying;
      return Boolean(run?.queued && run.reason.includes('owner-0001'));
    });
    assert.equal(buildBlockerKind({ kind: 'landing-check' }, task.id), 'try-owner');
    assert.deepEqual((await store.getTask(task.id)).trying?.android, { name: 'Pixel_9_Pro' });
    await owner();
    owner = undefined;
    await until(async () => (await store.getTask(task.id)).trying?.step === 'Preparing the copy');
    assert.ok(heavyLane().running.includes('a build for ' + task.id));
    const landing = queueBuild('landing-0001', signal, undefined, {
      shadow: { ...shadow, kind: 'test' }, kind: 'landing-check', landingTests: true,
    });
    landingDone = landing.ready.then(release => release());
    void landingDone.catch(() => {});
    const blocker = await Promise.race([landing.waiting, landingDone.then(() => undefined)]);
    assert.equal(blocker, task.id);
    await closed();
    await landingDone;
    assert.equal((await store.getTask(task.id)).trying?.running, false);
    await assert.rejects(access(booted), { code: 'ENOENT' });
  } finally {
    try { await closed(); await owner?.(); await landingDone?.catch(() => {}); }
    finally { store.close(); }
  }
});

test('Android cleanup signals only the process group with the stored Foreman marker', async t => {
  const pid = 65432;
  let alive = true;
  let marker = 'new-process';
  t.mock.method(ps, 'run', async () => ({ stdout: 'sh foreman-cmd-' + marker, stderr: '' }));
  const kill = t.mock.method(process, 'kill', (target: number, signal: NodeJS.Signals | 0) => {
    assert.equal(target, -pid);
    if (!alive) throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
    if (signal === 'SIGTERM') alive = false;
    else assert.equal(signal, 0);
    return true;
  });
  await stopAndroid({ name: 'Pixel', serial: 'emulator-5554' });
  assert.equal(kill.mock.callCount(), 0);
  const owned = { name: 'Pixel', serial: 'emulator-5554', started: { pid, identity: 'run-id' } };
  await stopAndroid(owned);
  assert.equal(alive, true);
  marker = 'run-id';
  await stopAndroid({ ...owned, released: true });
  assert.equal(alive, true);
  await stopAndroid(owned);
  assert.equal(alive, false);
});

test('Android build progress counts split Kotlin warning and error lines', () => {
  const count = buildIssueCounter(true);
  count.feed('w: file:///app/source');
  count.feed('.kt:24:9 Warning\ne: file:///app/other.kt:42:8 Error');
  count.flush();
  assert.deepEqual(count.issues, { warnings: 1, errors: 1 });
});
