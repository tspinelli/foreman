import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { setupSource } from '../core/repositories.ts';
import { heldCommand, ownsCommand, stopCommand } from './command.ts';
import { subscriptionEnvironment } from './runner.ts';
import { resolveCommand } from './try-simulator.ts';

export const androidTarget = 'Android emulator';
export interface AndroidRun {
  name: string;
  phones?: { serial: string; name: string; progress: string }[];
  emulatorProgress?: string;
  serial?: string;
  started?: { pid: number; identity: string };
  released?: true;
}

const exec = promisify(execFile);
const directory = (path: string) => lstat(path).then(info => info.isDirectory(), () => false);
const file = (path: string) => stat(path).then(info => info.isFile(), () => false);
const executable = async (path: string) => await file(path) && await access(path, constants.X_OK).then(() => true, () => false);
const json = (source: string) => { try { return JSON.parse(source); } catch { return undefined; } };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const deviceFlag = /^(?:--device(?:Id|-id)?|-d)$/;
const portFlag = /^(?:--port|-p)$/;
type AndroidCommand = { command: string; kind: 'expo' | 'react-native' | 'custom'; reason?: string; phoneReason?: string };

function plainCommand(command: string): AndroidCommand | undefined {
  const match = command.match(/^(?:npx(?: --no-install)? |\.\/node_modules\/\.bin\/)?(expo run:android|react-native run-android)((?: +(?:[\w./=:{},-]+|"[\w .-]+"|'[\w .-]+'))*)$/);
  if (!match) return;
  const kind = match[1].startsWith('expo') ? 'expo' : 'react-native';
  const flags = (match[2].match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(flag => flag.replace(/^(['"])(.*)\1$/, '$2'));
  const kept = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    const [name] = flag.split('=');
    if (deviceFlag.test(name) || portFlag.test(name)) {
      if (flag === name && flags[i + 1] && !flags[i + 1].startsWith('-')) i++;
    } else if (/^(?:--app-id|--appId|--appIdSuffix|--main-activity|--variant|--mode)(?:=|$)/.test(flag)) {
      if ((name === '--variant' || name === '--mode') && !/debug$/i.test(flag.includes('=') ? flag.split('=')[1] : flags[i + 1] ?? '')) return;
      kept.push(flag);
      if (flag === name) {
        const value = flags[++i];
        if (!value || !/^[\w.:-]+$/.test(value) || value.startsWith('-')) return;
        kept.push(value);
      }
    } else if (/^(?:--no-install|--no-build-cache|--all-arch|--active-arch-only)$/.test(flag)) kept.push(flag);
    else if (!/^(?:--no-bundler|--no-packager)$/.test(flag)) return;
  }
  return { kind, command: [match[1], ...kept].join(' ') };
}

export async function androidProject(cwd: string, override?: string): Promise<(AndroidCommand & { native: boolean }) | undefined> {
  const native = await directory(join(cwd, 'android'));
  const app = json(await setupSource(cwd, 'app.json'))?.expo;
  const config = (await setupSource(cwd, 'app.config.ts')) || (await setupSource(cwd, 'app.config.js'));
  // Inspect literal project configuration without executing code from the checkout.
  const platforms = config.match(/\bplatforms\s*:\s*\[([^\]]*)\]/)?.[1];
  const configured = platforms !== undefined
    ? !/^\s*(?:(?:['"][\w-]+['"])\s*,?\s*)*$/.test(platforms) || /['"]android['"]/.test(platforms)
    : !Array.isArray(app?.platforms) || app.platforms.includes('android');
  if (!native && !(configured && (app || config))) return;

  let resolved = override?.trim() || 'npm run android';
  const seen = new Set<string>();
  while (!seen.has(resolved)) {
    seen.add(resolved);
    const next = await resolveCommand(resolved, cwd);
    if (next === resolved) break;
    resolved = next;
  }
  const plain = plainCommand(resolved);
  if (plain) return { ...plain, native, reason: plain.kind === 'expo' ? remoteCacheReason(app, config) : undefined };
  const phoneReason = 'Clear or change the Android command in Project settings to install on phones.';
  if (override?.trim()) return { phoneReason,
    kind: 'custom', command: resolved, native,
    reason: resolved.includes('{port}') && resolved.includes('{device}') ? undefined
      : 'Use a full Expo or React Native Android command, or add {port} and {device} to your Android command in Project settings.',
  };
  const pkg = json(await setupSource(cwd, 'package.json'));
  const restriction = pkg?.scripts?.android ? { phoneReason } : {};
  return app || config || pkg?.dependencies?.expo || pkg?.devDependencies?.expo
    ? { ...restriction, kind: 'expo', command: 'expo run:android', native, reason: remoteCacheReason(app, config) }
    : { ...restriction, kind: 'react-native', command: 'react-native run-android', native };
}

function remoteCacheReason(app: any, config: string) {
  if (app?.buildCacheProvider || app?.experiments?.buildCacheProvider || /\bbuildCacheProvider['"]?\s*:/.test(config))
    return 'Remove the Expo build cache provider from the project or choose an Android command that builds locally in Project settings.';
}

export async function checkAndroidBuild(cwd: string, build: AndroidCommand & { native: boolean }) {
  if (build.kind === 'custom' || build.kind === 'expo' && !build.native) return;
  const gradle = await Promise.all([
    executable(join(cwd, 'android/gradlew')),
    ...['settings', 'build'].map(async name => await file(join(cwd, 'android', name + '.gradle')) || await file(join(cwd, 'android', name + '.gradle.kts'))),
  ]);
  const missing = ['gradlew (executable)', 'settings.gradle or settings.gradle.kts', 'build.gradle or build.gradle.kts'].filter((_, i) => !gradle[i]);
  if (missing.length) throw new Error('The android folder needs ' + missing.join(', ') + ' before it can build. Restore these Gradle files, or set an Android command in Project settings that generates them.');
}

export function androidCommand(build: AndroidCommand, port: number, name: string, serial: string) {
  if (build.kind === 'custom') return build.command.replaceAll('{port}', String(port)).replaceAll('{device}', serial);
  const run = 'npx --no-install ' + build.command + ' --port ' + port;
  if (build.kind === 'expo') return run + ' --device ' + quote(name);
  // Keep Metro in the command's process group so Stop can clean it up.
  return `npx --no-install react-native start --port ${port} &
metro=$!
trap 'kill "$metro" 2>/dev/null || true' EXIT
${run} --deviceId ${quote(serial)} --no-packager || exit $?
wait "$metro"`;
}

export function parseAndroidDevices(output: string) {
  return [...output.matchAll(/^(emulator-\d+)[ \t]+/gm)].map(match => match[1]);
}

async function androidSdk(source: NodeJS.ProcessEnv, home: string, signal?: AbortSignal) {
  const env = subscriptionEnvironment(source);
  const run = async (file: string, args: string[], abort = signal, timeout = 5000) =>
    (await exec(file, args, { env, timeout, signal: abort, maxBuffer: 4 * 1024 ** 2 })).stdout.trim();
  let sdk: string | undefined;
  for (const path of [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, join(home, 'Library/Android/sdk')]) {
    if (path && await stat(path).then(info => info.isDirectory(), () => false)) { sdk = path; break; }
  }
  if (!sdk) return { reason: 'Install the Android SDK in Android Studio or set ANDROID_HOME to your SDK folder.' };
  return { sdk, env, run };
}

async function androidJava({ sdk, env, run }: Extract<Awaited<ReturnType<typeof androidSdk>>, { sdk: string }>, javaHome: string) {
  const javaWorks = async (java?: string) => Boolean(java && await run(join(java, 'bin/java'), ['-version']).then(() => true, () => false));
  let java = env.JAVA_HOME;
  if (!await javaWorks(java)) {
    java = await run(javaHome, ['-F', '-v', '17']).catch(() => undefined);
    if (!await javaWorks(java)) {
      java = await run(javaHome, ['-F']).catch(() => undefined);
      if (!await javaWorks(java)) return { reason: 'Install a Java 17 JDK or set JAVA_HOME to your installed JDK.' };
    }
  }
  Object.assign(env, { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, JAVA_HOME: java,
    PATH: [join(java!, 'bin'), join(sdk, 'platform-tools'), join(sdk, 'emulator'), env.PATH].filter(Boolean).join(delimiter) });
  return { env, java: java! };
}

export async function androidBuildTools(source = process.env, home = homedir(), signal?: AbortSignal, javaHome = '/usr/libexec/java_home'):
  ReturnType<typeof androidJava> {
  const sdk = await androidSdk(source, home, signal);
  return sdk.sdk === undefined ? { reason: sdk.reason } : androidJava(sdk, javaHome);
}

export async function androidTools(source = process.env, home = homedir(), signal?: AbortSignal, javaHome = '/usr/libexec/java_home') {
  const tools = await androidSdk(source, home, signal);
  if (tools.sdk === undefined) return { reason: tools.reason };
  const { sdk, run } = tools;
  const adb = join(sdk, 'platform-tools/adb'), emulator = join(sdk, 'emulator/emulator');
  if (!await executable(adb)) return { reason: 'Install Android SDK Platform-Tools in Android Studio to add adb.' };
  const devices = await run(adb, ['devices', '-l']).catch(() => undefined);
  if (devices === undefined) return { reason: 'Check that adb can list devices, then press Check again.' };
  const phones = [...devices.matchAll(/^(\S+)\s+(device|unauthorized|offline)\b([^\r\n]*)/gm)]
    .filter(([, serial]) => !/^emulator-\d+$/.test(serial))
    .map(([, serial, state, details]) => ({
      serial, state, name: details.match(/\bmodel:(\S+)/)?.[1].replaceAll('_', ' ') || serial,
      connection: /:|_adb-tls-connect/.test(serial) ? 'Wireless' : 'USB',
    }));
  if (!phones.length && !await executable(emulator)) return { reason: 'Install Android Emulator in Android Studio’s SDK Manager.' };
  const java = await androidJava(tools, javaHome);
  if (!java.env) return { phones, reason: java.reason };
  const { env } = java;
  const list = await run(emulator, ['-list-avds']).catch(() => undefined);
  if (list === undefined && !phones.length) return { reason: 'Open Android Studio’s Device Manager and check that Android Emulator can list your virtual devices.' };
  const names = (list ?? '').split(/\r?\n/).map(name => name.trim()).filter(name => /^[\w.-]+$/.test(name));
  if (!names.length && !phones.length) return { reason: 'Add an Android virtual device in Android Studio’s Device Manager.' };
  const adbRun = (args: string[], abort?: AbortSignal, timeout?: number) => run(adb, args, abort, timeout);
  const running = await Promise.all(parseAndroidDevices(devices).map(async serial => ({
    serial, name: (await adbRun(['-s', serial, 'emu', 'avd', 'name']).catch(() => '')).split(/\r?\n/)[0].trim(),
  })));
  return { phones, emulator, env, adb: adbRun, devices: [...new Set(names)].map(name => ({
    name, serial: running.find(device => device.name === name)?.serial,
  })), running };
}

type Tools = Extract<Awaited<ReturnType<typeof androidTools>>, { emulator: string }>;

async function emulatorPort(occupied: string[], signal: AbortSignal) {
  const bind = (port: number) => new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject).listen(port, '127.0.0.1', () => resolve(server));
  });
  for (let port = 5554; port <= 5682; port += 2) {
    signal.throwIfAborted();
    if (occupied.includes('emulator-' + port)) continue;
    const console = await bind(port).catch(() => undefined);
    if (!console) continue;
    const adb = await bind(port + 1).catch(() => undefined);
    await new Promise<void>(resolve => console.close(() => resolve()));
    if (adb) { await new Promise<void>(resolve => adb.close(() => resolve())); return port; }
  }
  throw new Error('No Android emulator port is free. Close an unused emulator and try again.');
}

const pendingAndroid = (step?: string) => ['Waiting for the build', 'Installing the app', 'Opening the app'].includes(step ?? '');

export function phoneProgress(run: AndroidRun, step: string, line: string) {
  const match = line.trimEnd().match(/^FOREMAN_ANDROID (\S+) (.+)$/);
  if (!match) return step;
  const [, serial, progress] = match;
  const phone = run.phones?.find(phone => phone.serial === serial);
  if (phone) phone.progress = progress;
  else if (run.serial === serial) run.emulatorProgress = progress;
  else return step;
  if (pendingAndroid(progress)) return progress;
  const results = (run.phones ?? []).map(phone => phone.progress);
  if (run.emulatorProgress) results.push(run.emulatorProgress);
  if (results.some(pendingAndroid)) return step;
  return results.includes('App opened') ? 'Metro is running' : 'No device opened the app';
}

export function finishAndroid(run: AndroidRun | undefined, message: string) {
  for (const phone of run?.phones ?? []) if (pendingAndroid(phone.progress)) phone.progress = message;
  if (run && pendingAndroid(run.emulatorProgress)) run.emulatorProgress = message;
}

export async function stopAndroid(run?: AndroidRun, isolated = false) {
  const started = !run?.released && run?.started;
  // The private marker identifies the original process group, even if another
  // emulator later takes the same AVD name or console port.
  if (!started) return;
  const owned = await ownsCommand(started.pid, started.identity);
  if (owned) await stopCommand(started.pid);
  if (isolated && owned === undefined) throw new Error('Foreman could not confirm it owns the Android emulator process.');
}

export async function bootAndroid(tools: Tools, name: string, cwd: string, log: string, signal: AbortSignal,
  save: (run: AndroidRun) => Promise<void>, phase: (step: string, line: string) => Promise<void>, isolated = false) {
  const selected = tools.devices.find(device => device.name === name);
  if (!selected) throw new Error('That Android emulator is no longer available. Pick one in Try it and build again.');
  let serial = selected.serial;
  if (isolated && serial) throw new Error('That Android emulator is already open. Foreman needs one that is closed.');
  let exited = false;
  if (!serial) {
    if (tools.running.some(device => !device.name)) throw new Error('An Android emulator is starting or could not be identified. Wait for it to boot, then try again.');
    const port = await emulatorPort(tools.running.map(device => device.serial), signal);
    serial = 'emulator-' + port;
    await phase('Starting the emulator', 'Starting ' + name + '.');
    signal.throwIfAborted();
    const flags = isolated ? ' -read-only -no-window -no-audio -no-snapshot-load' : '';
    const child = heldCommand(`${quote(tools.emulator)} -avd ${quote(name)} -port ${port} -no-snapshot-save${flags} >> ${quote(log)} 2>&1`, cwd, tools.env);
    child.on('error', () => { exited = true; });
    child.once('exit', () => { exited = true; });
    child.unref();
    child.stdout.destroy(); child.stderr.destroy();
    try {
      if (!child.pid) throw new Error('Could not start ' + name + '. Check it in Android Studio.');
      await save({ name, serial, started: { pid: child.pid, identity: child.identity } });
      signal.throwIfAborted();
      child.stdin.end('start\n');
    } catch (error) {
      child.stdin.destroy();
      throw error;
    }
  } else await save({ name, serial });
  await phase('Waiting for Android to boot', 'Waiting for ' + name + ' to finish booting.');
  const boot = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
  while (!boot.aborted) {
    if (exited) throw new Error(name + ' closed before it finished booting. Open Watch the build for details.');
    const avd = await tools.adb(['-s', serial, 'emu', 'avd', 'name'], boot).catch(() => '');
    const ready = avd.split(/\r?\n/)[0].trim() === name &&
      await tools.adb(['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], boot).catch(() => '') === '1';
    if (ready && !exited) { signal.throwIfAborted(); return serial; }
    await pause(1000, undefined, { signal: boot }).catch(() => {});
  }
  signal.throwIfAborted();
  throw new Error(name + ' did not finish booting within five minutes. Check it in Android Studio and try again.');
}

export function androidProgress(step: string, output: string) {
  if (/\b(?:opening .* on |starting: intent|launching (?:the )?app)/i.test(output)) return 'Opening the app';
  if (/\b(?:installing (?:the app|.*\.apk)|installdebug\b)/i.test(output)) return 'Installing the app';
  return step;
}
