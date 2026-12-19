import { execFileSync, spawn } from 'node:child_process';
import { existsSync, globSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

export function phoneCommand(build: { kind: string; command: string }, port: number, serials: string[]) {
  const variant = build.command.match(/(?:--mode|--variant)[= ](\S+)/)?.[1] ?? 'debug';
  if (!['react-native', 'expo'].includes(build.kind) || !/^(?:[a-z][a-z0-9]*)?debug$/i.test(variant))
    throw new Error('Choose a plain Expo or React Native debug command in Project settings.');
  return [process.execPath, import.meta.filename, build.kind, variant, String(port), ...serials]
    .map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
}

function withinCopy(path: string) {
  if (realpathSync(path) !== resolve(path)) throw new Error('The Android build output must be inside the standard app module in this copy.');
}

export function debugApk(output: string, variant: string) {
  const files = globSync('**/output-metadata.json', { cwd: output }).map(file => join(output, file));
  const matches = files.flatMap(file => {
    withinCopy(file);
    const metadata = JSON.parse(readFileSync(file, 'utf8'));
    return metadata.variantName === variant && metadata.artifactType?.type === 'APK' ? [{ file, metadata }] : [];
  });
  const [match] = matches;
  const elements = match?.metadata.elements;
  const name = elements?.[0]?.outputFile;
  if (!/debug$/i.test(variant) || matches.length !== 1 || elements?.length !== 1 || elements[0].filters?.length ||
      typeof name !== 'string' || basename(name) !== name || !name.endsWith('.apk'))
    throw new Error('The standard android/app module must produce one combined debug APK for the selected variant.');
  const apk = join(dirname(match.file), name);
  withinCopy(apk);
  return apk;
}

const errors: [RegExp, string][] = [
  [/UPDATE_INCOMPATIBLE|signatures do not match/i, 'The installed app uses a different signing key.'],
  [/VERSION_DOWNGRADE/, 'A newer version is already installed.'],
  [/INSUFFICIENT_STORAGE/, 'Free up space on this device and try again.'],
  [/OLDER_SDK/, 'This device needs a newer Android version.'],
  [/NO_MATCHING_ABIS|CPU_ABI_INCOMPATIBLE/, 'This build does not support this device’s processor.'],
  [/offline|unauthorized|not found|disconnected/i, 'Reconnect the device and accept the debugging prompt.'],
];

export function openDevices(sdk: string, serials: string[], apk: string, port: string, pkg: string, activity: string, scheme?: string) {
  let opened = 0;
  for (const serial of serials) {
    const progress = (step: string) => console.log('FOREMAN_ANDROID ' + serial + ' ' + step);
    const adb = (...args: string[]) => execFileSync(join(sdk, 'platform-tools/adb'), ['-s', serial, ...args], { encoding: 'utf8', timeout: 120000 });
    try {
      progress('Installing the app');
      adb('install', '-r', apk);
      adb('reverse', 'tcp:' + port, 'tcp:' + port);
      progress('Opening the app');
      const result = scheme ? adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', scheme + '://expo-development-client/?url=' + encodeURIComponent('http://127.0.0.1:' + port), '-p', pkg)
        : adb('shell', 'am', 'start', '-W', '-n', pkg + '/' + activity);
      if (/Error:|Exception|Status: timeout/i.test(result)) throw new Error(result);
      opened++;
      progress('App opened');
    } catch (error) {
      const message = String(error) + (error as any).stdout;
      console.error(message);
      progress(errors.find(([pattern]) => pattern.test(message))?.[1] ?? 'Could not install or open the app. Check the build log.');
    }
  }
  if (!opened) throw new Error('No device opened the app. Check each device’s result.');
}

export function inspectApk(sdk: string, apk: string) {
  const aapt = globSync('*/aapt2', { cwd: join(sdk, 'build-tools') }).sort((a,b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  if (!aapt) throw new Error('Install Android SDK Build-Tools to verify the debug APK.');
  const dump = (...args: string[]) => execFileSync(join(sdk, 'build-tools', aapt), ['dump', ...args], { encoding: 'utf8' });
  const info = dump('badging', apk);
  const pkg = info.match(/^package: name='([\w.]+)'/m)?.[1];
  const activity = info.match(/^launchable-activity: name='([\w.]+)'/m)?.[1];
  if (!/^application-debuggable\s*$/m.test(info) || !pkg || !activity) throw new Error('The APK must be debuggable and contain an app that can be opened.');
  const manifest = dump('xmltree', apk, '--file', 'AndroidManifest.xml');
  const schemes = [...manifest.matchAll(/android:scheme[^=\n]*="([a-z][a-z0-9+.\-]*)"/gi)].map(m => m[1]);
  const scheme = schemes.find(s => s.startsWith('exp+')) ?? (/expo\.modules\.devlauncher/.test(manifest) ? schemes.find(s => !['http','https'].includes(s)) : undefined);
  return { pkg, activity, scheme };
}

async function install(kind: string, variant: string, port: string, serials: string[]) {
  const run = (exe: string, args: string[]) => execFileSync(exe, args, { stdio: 'inherit' });
  if (!existsSync('android') && kind === 'expo') run('npx', ['--no-install', 'expo', 'prebuild', '--platform', 'android', '--no-install']);
  const output = resolve('android/app/build/outputs/apk');
  if (existsSync(output)) { withinCopy(output); rmSync(output, { recursive: true }); }
  if (!existsSync('android/app')) throw new Error('Phone builds need the standard android/app module.');
  withinCopy('android/app');
  const task = variant[0].toUpperCase() + variant.slice(1);
  run('./android/gradlew', ['-p', 'android', ':app:assemble' + task, '--no-scan', '-PreactNativeDevServerPort=' + port,
    '-I', join(import.meta.dirname, 'android-debug.gradle')]);
  const apk = debugApk(output, variant);
  const sdk = process.env.ANDROID_HOME!;
  const { pkg, activity, scheme } = inspectApk(sdk, apk);
  const metro = spawn('npx', ['--no-install', scheme ? 'expo' : kind, 'start', ...(scheme ? ['--dev-client'] : []), ...(scheme || kind === 'expo' ? ['--localhost'] : ['--host', '127.0.0.1']), '--port', port], { stdio: 'inherit' });
  const exited = new Promise<number>((resolve, reject) => { metro.once('exit', code => resolve(code ?? 1)); metro.once('error', reject); });
  try {
    let ready = false;
    for (let i = 0; i < 90 && metro.exitCode === null; i++) {
      ready = await fetch('http://127.0.0.1:' + port + '/status', { signal: AbortSignal.timeout(1000) }).then(r => r.text()).then(t => t.includes('packager-status:running')).catch(() => false);
      if (ready) break;
      await pause(1000);
    }
    if (!ready) throw new Error('Metro did not start. Open Watch the build for details.');
    openDevices(sdk, serials, apk, port, pkg, activity, scheme);
    process.exitCode = await exited;
  } finally { metro.kill(); }
}

if (import.meta.main) {
  const [kind, variant, port, ...serials] = process.argv.slice(2);
  await install(kind, variant, port, serials).catch(error => { console.error(error.message); process.exitCode = 1; });
}
