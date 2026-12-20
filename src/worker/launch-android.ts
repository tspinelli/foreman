import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { atomicWrite, textFile } from '../core/files.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { ownsCommand } from './command.ts';
import type { Context } from './index.ts';
import { currentLaunchTree, launchSources } from './launch-check.ts';
import { launchEnabled, redact, type LaunchShell } from './launch-gate.ts';
import { launchSlot } from './launch-simulator.ts';
import { quote } from './release-launch.ts';
import { releaseTaskSlotWait } from './task-budget.ts';
import { androidProject, androidTools, bootAndroid, checkAndroidBuild, stopAndroid, type AndroidRun } from './try-android.ts';

type Report = NonNullable<Task['android_launch_check']>;
type Outcome = Omit<Report, 'tree'>;
type Tools = Extract<Awaited<ReturnType<typeof androidTools>>, { emulator: string }>;

const signingRefusal = 'Foreman skipped Android signing: ';
const signingInit = String.raw`
import java.nio.file.Files

if (gradle.parent != null) return  // Leave buildSrc and included build logic alone.
def refuse = { message -> throw new GradleException('${signingRefusal}' + message) }
def signing = [:]
gradle.beforeProject { p ->
    p.pluginManager.withPlugin('com.android.application') {
        if (p.path != ':app') return
        def components = p.extensions.findByName('androidComponents')
        if (components == null) refuse('This Android Gradle plugin cannot safely override release signing.')
        p.layout.buildDirectory.set(new File(System.getenv('FOREMAN_ANDROID_OUTPUT')))
        def checkProperties = {
            def injected = { it.startsWith('android.injected.signing.') }
            if (p.properties.keySet().any(injected) ||
                gradle.startParameter.projectProperties.keySet().any(injected) ||
                System.properties.stringPropertyNames().any { it.startsWith('org.gradle.project.android.injected.signing.') } ||
                System.getenv().keySet().any { it.startsWith('ORG_GRADLE_PROJECT_android.injected.signing.') }) {
                refuse('Gradle properties supply signing values. Remove those overrides for this check.')
            }
        }
        def verifyDebug = { android, debug ->
            def key = debug?.storeFile
            if (key?.name != 'debug.keystore' || key.canonicalFile.name != 'debug.keystore' ||
                !debug.keyAlias?.equalsIgnoreCase('androiddebugkey') || !key.isFile()) {
                refuse('The app needs an existing standard debug keystore. Foreman will not create one.')
            }
            if (android.signingConfigs.any { config ->
                def other = config.storeFile
                config.name != 'debug' && other != null &&
                    (key.canonicalFile == other.canonicalFile ||
                    (other.isFile() && Files.isSameFile(key.toPath(), other.toPath())))
            }) refuse('The debug keystore is also used by another signing setup.')
        }
        try {
            components.finalizeDsl({ android ->
                checkProperties()
                def debug = android.signingConfigs.findByName('debug')
                verifyDebug(android, debug)
                def release = android.buildTypes.findByName('release')
                if (release == null) refuse('The app has no release build type.')
                release.signingConfig = debug
                signing = [android: android, release: release, debug: debug]
            } as org.gradle.api.Action)
        } catch (MissingMethodException ignored) {
            refuse('This Android Gradle plugin cannot safely override release signing.')
        }
        gradle.taskGraph.whenReady {
            checkProperties()
            if (signing.release?.signingConfig != signing.debug || signing.debug == null)
                refuse('The release build did not keep the debug signing override.')
            verifyDebug(signing.android, signing.debug)
            def extension = p.extensions.findByName('android')
            def variants = extension.hasProperty('applicationVariants') ?
                extension.applicationVariants.findAll { it.buildType.name == 'release' } : []
            if (!variants || variants.any { variant ->
                def actual = variant.signingConfig
                actual?.storeFile?.canonicalFile != signing.debug.storeFile.canonicalFile ||
                    actual?.keyAlias != signing.debug.keyAlias
            }) refuse('Foreman could not confirm debug signing for every release variant.')
        }
    }
}
gradle.taskGraph.whenReady { graph ->
    if (!signing || graph.allTasks.any { task ->
        task.project.path != ':app' && task.project.plugins.hasPlugin('com.android.application')
    }) refuse('Foreman could not verify signing for this Gradle build.')
}
`;

const recordedPath = (store: ForemanStore) => store.path('cache', 'launch-check', 'android.json');
async function stopRecordedAndroid(store: ForemanStore, stop: typeof stopAndroid) {
  const path = await recordedPath(store);
  const run: AndroidRun | null = JSON.parse(await textFile(path, 'null'));
  if (!run?.started) return;
  await stop(run, true);
  await rm(path, { force: true });
}

export async function startupAndroidShutdown(store: ForemanStore) {
  try {
    if (!await textFile(await recordedPath(store), '')) return;
    const release = await launchSlot(store, AbortSignal.timeout(180_000), 'worker startup', null);
    try { await stopRecordedAndroid(store, stopAndroid); }
    finally { await release(); }
  } catch { /* A later Android check can retry cleanup and report the reason. */ }
}

async function ownedTransport(tools: Tools, run: AndroidRun, signal: AbortSignal) {
  const port = run.serial?.match(/^emulator-(\d+)$/)?.[1];
  const started = run.started;
  if (!port || !started || !await ownsCommand(started.pid, started.identity)) return;
  const devices = await tools.adb(['devices', '-l'], signal);
  const transport = devices.split('\n').find(line => line.split(/\s+/, 1)[0] === run.serial)?.match(/\btransport_id:(\d+)\s*$/)?.[1];
  if (!transport) return;
  // A different process can take the console port before bootAndroid connects.
  const exec = promisify(execFile);
  const options = { signal, timeout: 3000, env: tools.env };
  const listeners = (await exec('/usr/sbin/lsof', ['-nP', '-a', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], options)).stdout;
  for (const [, pid] of listeners.matchAll(/^p(\d+)$/gm)) {
    const group = (await exec('/bin/ps', ['-p', pid, '-o', 'pgid='], options)).stdout.trim();
    if (Number(group) === started.pid) return transport;
  }
}

export interface AndroidLaunchRunner {
  tools(signal: AbortSignal): ReturnType<typeof androidTools>;
  boot: typeof bootAndroid;
  stop: typeof stopAndroid;
  transport: typeof ownedTransport;
  slot?: typeof launchSlot;
  wait(signal: AbortSignal): Promise<void>;
}
export const androidLaunchRunner: AndroidLaunchRunner = {
  tools: signal => androidTools(undefined, undefined, signal),
  boot: bootAndroid, stop: stopAndroid, transport: ownedTransport,
  wait: signal => sleep(20_000, undefined, { signal }),
};

function availableEmulator(tools: Tools) {
  if (tools.running.some(device => !tools.devices.some(avd => avd.name === device.name)))
    throw new Error('An open Android emulator could not be identified. Wait for it to finish starting and try again.');
  const device = tools.devices.find(avd => !avd.serial);
  if (!device) throw new Error('All Android emulators are open. Close an unused emulator to let Foreman run this check.');
  return device.name;
}

async function releaseApk(output: string) {
  const root = join(output, 'outputs', 'apk');
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
    .catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  const apks = entries.filter(entry => entry.isFile() && entry.name.endsWith('.apk'));
  if (apks.length !== 1) throw new Error('Expected one release APK, but found ' + apks.length + '.');
  const [apk] = apks;
  const { applicationId, variantName, elements } = JSON.parse(await textFile(join(apk.parentPath, 'output-metadata.json'), '{}'));
  if (typeof applicationId !== 'string' || !/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(applicationId)
    || typeof variantName !== 'string' || !/release$/i.test(variantName)
    || elements?.length !== 1 || elements[0]?.outputFile !== apk.name || elements[0]?.filters?.length)
    throw new Error('Foreman could not identify a single installable release APK and its app ID.');
  return { apk: join(apk.parentPath, apk.name), applicationId: applicationId as string };
}

function appCrashes(output: string, app: string) {
  const id = app.replaceAll('.', '\\.');
  const process = new RegExp('(?:\\bProcess: |>>> )' + id + '(?=[:, ]|$)');
  return output.split(/(?=^[^\n]*(?:FATAL EXCEPTION:|\*\*\* \*\*\* \*\*\*))/m)
    .filter(entry => process.test(entry)).join('').trim();
}

const skipped = (detail: string): Outcome => ({ status: 'skipped', detail: redact(detail).slice(0, 500) });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function tryRelease(store: ForemanStore, runner: AndroidLaunchRunner, output: string, temp: string, signal: AbortSignal,
  phase: (step: string, line: string) => Promise<void>, saveLog: (text: string) => Promise<string>): Promise<Outcome> {
  const { apk, applicationId: app } = await releaseApk(output);
  await stopRecordedAndroid(store, runner.stop);
  const tools = await runner.tools(signal);
  if (tools.emulator === undefined) return skipped(tools.reason);
  const name = availableEmulator(tools);
  let run: AndroidRun | undefined;
  try {
    const serial = await runner.boot(tools, name, temp, join(temp, 'emulator.log'), signal, async started => {
      run = started;
      await atomicWrite(await recordedPath(store), JSON.stringify(started));
    }, phase, true);
    const transport = run?.started && run.serial === serial && await runner.transport(tools, run, signal);
    if (!transport) return skipped('Foreman could not verify that it started this Android emulator.');
    const adb = (args: string[], timeout?: number) => tools.adb(['-t', transport, ...args], signal, timeout);
    await phase('Installing the Android release build', '');
    const installed = await adb(['install', '-r', apk], 120_000).catch(() => '');
    signal.throwIfAborted();
    if (!/^Success$/m.test(installed)) return skipped('The emulator refused to install the release APK.');
    const intent = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER'];
    const activity = (await adb(['shell', 'cmd', 'package', 'resolve-activity', '--brief', ...intent, app])).split('\n').at(-1)?.trim();
    if (!activity?.startsWith(app + '/') || !/^[\w.$]+\/[\w.$]+$/.test(activity))
      return skipped('The Android release app has no launcher activity Foreman can open.');
    const since = await adb(['shell', 'date', '+%m-%dT%H:%M:%S']);
    if (!/^\d\d-\d\dT\d\d:\d\d:\d\d$/.test(since)) return skipped('Foreman could not read the emulator clock for crash capture.');
    await phase('Watching the Android release app launch', '');
    const opened = await adb(['shell', 'am', 'start', '-W', ...intent, '-n', quote(activity)], 30_000).catch(() => '');
    await runner.wait(signal);
    const crash = redact(appCrashes(await adb(['logcat', '-b', 'crash', '-d', '-v', 'brief', '-T', since.replace('T', ' ') + '.000']), app));
    if (crash) return { status: 'crashed', detail: crash.split('\n').slice(0, 5).join('\n').slice(0, 700), log: await saveLog(crash) };
    const pid = await adb(['shell', 'pidof', app]).catch(() => '');
    return /^Status: ok$/m.test(opened) && /^\d+(?: \d+)*$/.test(pid)
      ? { status: 'launched', detail: 'The Android app stayed open for 20 seconds.' }
      : skipped('Foreman could not confirm the Android app stayed open. No app crash appeared in the log.');
  } finally {
    if (run?.started) {
      await runner.stop(run, true);
      await rm(await recordedPath(store), { force: true });
    }
  }
}

type Host = { store: ForemanStore; shell: LaunchShell; androidLaunch: AndroidLaunchRunner; save(ctx: Context, update: (task: Task) => Task): Promise<Task> };

export async function recordAndroidLaunch(host: Host, ctx: Context, project: Project, task: Task, files: string[], cwd: string) {
  if (task.state !== 'checking') return;
  const { store, androidLaunch: runner } = host;
  const taskSignal = ctx.controller.signal;
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(20 * 60_000)]);
  let tree: string | undefined, outcome: Outcome | undefined, temp: string | undefined;
  try {
    const android = launchEnabled(project) && launchSources(project, files).length ? await androidProject(cwd) : undefined;
    if (!android) {
      if (task.android_launch_check) await host.save(ctx, current => ({ ...current, android_launch_check: undefined }));
      return;
    }
    tree = await currentLaunchTree(task, signal);
    if (tree && task.android_launch_check?.tree === tree) return;
    if (!tree) throw new Error('Foreman could not identify the task code for the Android release check.');
    if (!android.native) throw new Error('There is no android folder. This check needs the project’s native Gradle files.');
    await checkAndroidBuild(cwd, android);
    const tools = await runner.tools(signal);
    if (!tools.emulator) throw new Error(tools.reason);
    // A recorded instance may still be closing after a restart. Recheck it under the launch slot.
    if (!await textFile(await recordedPath(store), '')) availableEmulator(tools);
    const cache = await store.path('cache', 'launch-check');
    await mkdir(cache, { recursive: true });
    temp = await mkdtemp(join(cache, 'android-'));
    const working = temp;
    const init = join(working, 'debug-signing.gradle'), output = join(working, 'output');
    await writeFile(init, signingInit);
    const env = { ANDROID_HOME: tools.env.ANDROID_HOME, ANDROID_SDK_ROOT: tools.env.ANDROID_SDK_ROOT, JAVA_HOME: tools.env.JAVA_HOME,
      PATH: tools.env.PATH, FOREMAN_ANDROID_OUTPUT: output, SENTRY_DISABLE_AUTO_UPLOAD: 'true' };
    const command = Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => key + '=' + quote(value!, true)).join(' ')
      + ' ./android/gradlew -p android --init-script ' + quote(init, true)
      + ' :app:assembleRelease -Pandroid.builder.sdkDownload=false --no-daemon --no-configuration-cache --console=plain';
    const saveLog = async (contents: string) => {
      const run = Math.max(0, ...(await store.readRuns(ctx.id)).map(run => run.run));
      const log = run + '/android-launch-' + basename(working) + '.log';
      await atomicWrite(join(dirname(await store.taskFile(ctx.id)), 'runs', log), contents + '\n');
      return log;
    };
    const phase = (step: string) => store.activity(ctx.id, step, true);
    const result = await host.shell(ctx, command, cwd, join(working, 'build.log'), 'task-check', undefined, false, undefined, false, false, async (_buildCwd, builtTree) => {
      if (builtTree !== tree) throw new Error('The task code changed before Foreman built it.');
    }, signal);
    signal.throwIfAborted();
    const reason = result.output.split('\n').find(line => line.includes(signingRefusal))?.split(signingRefusal)[1];
    if (reason) outcome = skipped(reason);
    else if (result.setupFailure) outcome = skipped(result.setupFailure);
    else if (result.exit) {
      if (/SDK location not found|SDK (?:package|component)|failed to find target|JAVA_HOME is|Could not (?:GET|download|resolve all)|UnknownHostException|No space left on device|signingConfig.*(?:missing|required)|storeFile.*(?:missing|required)/i.test(result.output))
        outcome = skipped('Gradle could not run the release build with the current Android setup.');
      else outcome = { status: 'did-not-build', detail: 'Gradle could not build the Android release APK.', log: await saveLog(redact(result.output).slice(-200_000)) };
    } else {
      ctx.building ??= Date.now();
      const release = await (runner.slot ?? launchSlot)(store, signal, ctx.id, project.id);
      releaseTaskSlotWait(ctx);
      try { outcome = await tryRelease(store, runner, output, working, signal, phase, saveLog); }
      finally { await release(); }
    }
  } catch (error) {
    taskSignal.throwIfAborted();
    outcome = skipped(signal.aborted ? 'The Android release check ran out of time.' : message(error));
  } finally {
    releaseTaskSlotWait(ctx);
    if (temp) await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
  taskSignal.throwIfAborted();
  if (outcome || task.android_launch_check) await host.save(ctx, current => ({
    ...current, android_launch_check: outcome && { ...outcome, tree },
  }));
}
