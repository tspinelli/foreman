import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ForemanStore, Project, Task } from '../src/core/index.ts';
import type { Context } from '../src/worker/index.ts';
import { shareWithAndroidLaunch } from '../src/worker/check-runner.ts';
import { recordAndroidLaunch, type AndroidLaunchRunner } from '../src/worker/launch-android.ts';

async function fixture(t: TestContext, mode: 'launched' | 'crashed' | 'in use' | 'signing refusal') {
  const root = await mkdtemp(join(tmpdir(), 'foreman-launch-android-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'worktree');
  await mkdir(join(cwd, 'android'), { recursive: true });
  for (const name of ['gradlew', 'settings.gradle', 'build.gradle']) {
    await writeFile(join(cwd, 'android', name), '', { mode: 0o755 });
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd }).toString().trim();
  git('init', '-q');
  git('add', 'android');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Android app');
  const tree = git('rev-parse', 'HEAD^{tree}');
  let task = { id: 'trial-0001', state: 'checking', worktree: cwd } as Task;
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  const store = {
    path: async (...parts: string[]) => join(root, ...parts),
    activity: async () => {},
    taskFile: async () => join(root, 'task', 'task.json'), readRuns: async () => [],
  } as unknown as ForemanStore;
  const project = { id: 'trial', repo: cwd, subdir: '', release_launch_check: true } as Project;
  const owner = { name: 'Owner_Pixel', serial: 'emulator-5554' };
  const started = { name: 'Closed_Pixel', serial: 'emulator-5556', started: { pid: 99, identity: 'fake-owned' } };
  const stopped: string[] = [];
  const adbCalls: string[][] = [];
  let powerOns = 0, builds = 0;
  const crash = [
    'E/AndroidRuntime(12): FATAL EXCEPTION: main',
    'E/AndroidRuntime(12): Process: com.example.unrelated, PID: 12',
    'E/AndroidRuntime(19): FATAL EXCEPTION: main',
    'E/AndroidRuntime(19): Process: com.example.app, PID: 19',
    'E/AndroidRuntime(19): IllegalStateException: token=fixture-secret',
    'E/AndroidRuntime(19): at ExampleActivity.onCreate',
    'E/AndroidRuntime(19): at android.app.Activity.performCreate',
    'E/AndroidRuntime(19): full stack line',
  ].join('\n');
  const androidLaunch: AndroidLaunchRunner = {
    tools: async () => ({
      emulator: '/fake/emulator', env: { ANDROID_HOME: '/fake/sdk', JAVA_HOME: '/fake/jdk' },
      phones: [],
      devices: mode === 'in use' ? [owner] : [owner, { name: started.name, serial: undefined }],
      running: [owner],
      adb: async args => {
        adbCalls.push(args);
        assert.deepEqual(args.slice(0, 2), ['-t', '27']);
        if (args[2] === 'install') return 'Success';
        if (args[2] === 'logcat') return mode === 'crashed' ? crash : '';
        if (args[3] === 'cmd') return 'com.example.app/.MainActivity';
        if (args[3] === 'date') return '12-19T15:01:00';
        if (args[3] === 'am') return 'Status: ok';
        if (args[3] === 'pidof') return '19';
        assert.fail('Unexpected adb command ' + args.join(' '));
      },
    }),
    boot: async (_tools, name, _cwd, _log, _signal, save, _phase, isolated) => {
      powerOns++;
      assert.equal(name, started.name);
      assert.equal(isolated, true);
      await save(started);
      return started.serial;
    },
    transport: async (_tools, run) => { assert.deepEqual(run, started); return '27'; },
    slot: async () => Object.assign(async () => {}, { token: 'fake-launch-slot' }),
    stop: async run => { stopped.push(run!.name); },
    wait: async () => {},
  };
  const run = () => recordAndroidLaunch({
    store, androidLaunch,
    save: async (_ctx, update) => task = update(task),
    shell: async (_ctx, command, _cwd, _log, origin, _clearBy, _gateBuild, _tests, _isolate, _testsGate, afterBuild, signal) => {
      builds++;
      assert.equal(origin, 'task-check');
      assert.ok(signal);
      assert.match(command, /SENTRY_DISABLE_AUTO_UPLOAD='true'/);
      assert.match(command, /:app:assembleRelease .*--no-daemon --no-configuration-cache/);
      assert.match(command, /-Pandroid\.builder\.sdkDownload=false/);
      const init = await readFile(command.match(/--init-script '([^']+)'/)![1], 'utf8');
      assert.match(init, /release\.signingConfig = debug/);
      assert.match(init, /key\.isFile\(\)/);
      assert.match(init, /Files\.isSameFile/);
      assert.match(init, /taskGraph\.whenReady/);
      const result = { exit: 0, output: '', releaseInterrupted: false };
      if (mode === 'signing refusal') return { ...result, exit: 1, output: '> Foreman skipped Android signing: The app needs an existing standard debug keystore.' };
      const output = join(command.match(/FOREMAN_ANDROID_OUTPUT='([^']+)'/)![1], 'outputs', 'apk', 'release');
      await mkdir(output, { recursive: true });
      await writeFile(join(output, 'app-release.apk'), 'fake APK');
      await writeFile(join(output, 'output-metadata.json'), JSON.stringify({
        applicationId: 'com.example.app', variantName: 'release', elements: [{ outputFile: 'app-release.apk', filters: [] }],
      }));
      await afterBuild!(cwd, tree);
      return result;
    },
  }, ctx, project, task, ['android/build.gradle'], cwd);
  return { run, get report() { return task.android_launch_check!; }, get builds() { return builds; },
    get powerOns() { return powerOns; }, stopped, adbCalls, store };
}

test('the Android release check launches on an owned transport and reuses the report for the same tree', async t => {
  const f = await fixture(t, 'launched');
  await f.run();
  assert.equal(f.report.status, 'launched');
  assert.equal(f.powerOns, 1);
  assert.deepEqual(f.stopped, ['Closed_Pixel']);
  assert.equal(f.adbCalls.filter(call => call.includes('install')).length, 1);
  assert.ok(!f.adbCalls.some(call => call.includes('uninstall')));
  await f.run();
  assert.equal(f.builds, 1);
});

test('the Android launch report shows the app crash and saves the full redacted stack', async t => {
  const f = await fixture(t, 'crashed');
  await f.run();
  assert.equal(f.report.status, 'crashed');
  assert.match(f.report.detail, /FATAL EXCEPTION: main/);
  assert.match(f.report.detail, /token=\[redacted\]/);
  assert.doesNotMatch(f.report.detail, /full stack line/);
  const log = await readFile(await f.store.path('task', 'runs', f.report.log!), 'utf8');
  assert.match(log, /full stack line/);
  assert.doesNotMatch(log, /fixture-secret|com\.example\.unrelated/);
  assert.deepEqual(f.stopped, ['Closed_Pixel']);
});

test('the Android release check skips when the only emulator is open or debug signing is refused', async t => {
  for (const [mode, reason, builds] of [['in use', /All Android emulators are open/, 0],
    ['signing refusal', /existing standard debug keystore/, 1]] as const) {
    const f = await fixture(t, mode);
    await f.run();
    assert.equal(f.report.status, 'skipped');
    assert.match(f.report.detail, reason);
    assert.equal(f.builds, builds);
    assert.equal(f.powerOns, 0);
    assert.deepEqual(f.stopped, []);
  }
});

test('the Android release build shares the exact debug keystore filename and excludes other signing files', () => {
  const files = ['android/app/debug.keystore', 'debug.keystore', 'android/local.properties',
    'android/app/upload.keystore', 'android/app/not-debug.keystore', 'android/app/DEBUG.KEYSTORE',
    'upload.jks', 'upload.jceks', 'upload.p12', 'upload.pfx', 'upload.pem', 'upload.key'];
  assert.deepEqual(files.filter(shareWithAndroidLaunch), ['android/app/debug.keystore', 'debug.keystore', 'android/local.properties']);
});
