import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { Project, Task, TryTarget } from '../core/types.ts';
import { setupSource } from '../core/repositories.ts';
import { git } from './git.ts';
import { nativeChange } from './build-copy.ts';

const exec = promisify(execFile);
const simctl = async (...args: string[]) => (await exec('/usr/bin/xcrun', ['simctl', ...args], { timeout: 5000 })).stdout;
const expoStart = /^(?:npx )?expo start(?= |$)[\w ./{}=:-]*$/;

export function simulatorStatus(installed: 'development' | 'release' | 'missing' | 'unknown', native?: string) {
  if (installed === 'release') return { status: 'blocked', installed: 'Release build installed', reason: 'Its code is built in. Build a development copy to see this task.' };
  const label = { development: 'Development build installed', missing: 'No app installed', unknown: 'Installation could not be verified' }[installed];
  if (installed === 'development' && !native) return { status: 'ready', installed: label, reason: 'The installed development build can load this task.' };
  return { status: 'build', installed: label, reason: native || 'Build and install this task to try it.' };
}

const nativeHistory = new Map<string, Promise<string | undefined>>();

export function simulatorNativeHistory(project: Project, task: Task, cwd: string, target: TryTarget,
  app: { identity?: string; builtAt?: number }, signal: AbortSignal) {
  const date = app.builtAt && new Date(app.builtAt);
  const built = date && Number.isFinite(date.getTime()) ? ` The installed app was built on ${date.toLocaleString()}.` : '';
  const unknown = 'Foreman could not check whether the installed app matches the native code in this task.' + built;
  if (!built || !app.identity || !task.base) return Promise.resolve(unknown);
  const key = JSON.stringify([project.repo, project.subdir, task.base, app.identity, target.native]);
  const cached = nativeHistory.get(key);
  if (cached) return cached;
  const check = (async () => {
    const before = await git(cwd, ['rev-list', '--first-parent', '-1', `--before=@${Math.floor(app.builtAt! / 1000)}`, task.base!], signal);
    if (!before) return unknown;
    if (before === task.base) return;
    const paths = await git(cwd, ['diff', '--name-only', '--no-renames', '--relative', '-z', before, task.base!, '--', '.'], signal);
    const native = await nativeChange(project, { ...task, base: before }, cwd, target.native, signal, paths.split('\0').filter(Boolean), task.base);
    if (native) return `The project’s native code changed after this app was built (${native}).` + built;
  })().catch(() => {
    nativeHistory.delete(key);
    return unknown;
  });
  if (nativeHistory.size >= 200) nativeHistory.delete(nativeHistory.keys().next().value!);
  nativeHistory.set(key, check);
  return check;
}

export const missingNativeModule = (output: string) => /Cannot find native module/i.test(stripVTControlCharacters(output));

export async function resolveCommand(command: string, cwd: string) {
  command = command.trim().match(/^zsh -l(?:i)?c\s+(['"])(.*)\1$/)?.[2] ?? command.trim();
  const recipe = command.match(/^just ([\w-]+)$/)?.[1];
  if (recipe) {
    const source = (await setupSource(cwd, 'justfile')) || (await setupSource(cwd, 'Justfile'));
    // Read the first recipe command without executing project code.
    const lines = source.split(/\r?\n/);
    const index = lines.findIndex(line => line.trim() === recipe + ':');
    if (index >= 0 && /^\s/.test(lines[index + 1] ?? '')) command = lines[index + 1].trim();
  }
  const script = command.match(/^npm run ([\w:-]+)$/)?.[1];
  if (script) {
    try { const value = JSON.parse(await setupSource(cwd, 'package.json')).scripts?.[script]; if (typeof value === 'string') command = value; } catch {}
  }
  return command;
}

export async function expoCommand(fast: string, cwd: string) {
  const command = await resolveCommand(fast, cwd);
  if (typeof command !== 'string' || !expoStart.test(command) || /(?:^| )--(?:web|android|go|tunnel)(?: |$)/.test(command)) return;
  const args = command.replace(/ (?:--ios|-i|--dev-client)(?= |$)/g, '')
    .replace(/ (?:--port(?:=| +)|-p +)[^ ]+/g, '')
    .replace(/^(?:npx )?expo/, 'npx --no-install expo');
  return args + ' --dev-client';
}

type Device = { name: string; udid: string; dataPath: string; state: string; isAvailable?: boolean; isDeleted?: boolean };
type SimulatorTarget =
  | { installed: 'missing' | 'unknown'; device?: never; scheme?: never; bundle?: never; identity?: never; builtAt?: never }
  | { installed: 'development' | 'release'; device: Device; scheme?: string; bundle: string; identity?: string; builtAt?: number };

export async function simulatorTarget(target: TryTarget, cwd: string, listDevices: typeof simctl | false = simctl): Promise<SimulatorTarget | undefined> {
  const command = await resolveCommand(target.full, cwd);
  const explicit = command.match(/(?:--device\s+|run-ios-device\.sh\s+)["']([^"']+)["']/)?.[1]
    ?? (target.fast && (await resolveCommand(target.fast, cwd)).match(/(?:^|\s)["']((?:iPhone|iPad)[^"']*)["']/i)?.[1]);
  const name = explicit || target.name;
  if (!explicit && !/\b(?:iphone|ipad|simulator|sim)\b/i.test(target.name.replaceAll('-', ' ')) && !/\b(?:expo run:ios|iphonesimulator|simctl)\b/.test(command)) return;
  if (!listDevices) return { installed: 'unknown' as const };
  try {
    const ios = await readdir(join(cwd, 'ios')).catch(() => []);
    const ids = new Set<string>();
    for (const entry of ios.filter(entry => entry.endsWith('.xcodeproj'))) {
      const source = await setupSource(cwd, 'ios/' + entry + '/project.pbxproj');
      for (const match of source.matchAll(/PRODUCT_BUNDLE_IDENTIFIER = "?([\w.-]+)"?;/g)) ids.add(match[1]);
    }
    // App extensions are children of the app's identifier.
    const apps = [...ids].filter(id => ![...ids].some(parent => id.startsWith(parent + '.')));
    let bundle = apps.length === 1 ? apps[0] : undefined;
    if (!bundle) {
      try {
        const configured = JSON.parse(await setupSource(cwd, 'app.json')).expo?.ios?.bundleIdentifier;
        if (typeof configured === 'string' && (!apps.length || apps.includes(configured))) bundle = configured;
      } catch {}
    }
    if (!bundle) return { installed: 'unknown' as const };
    const devices = JSON.parse(await listDevices('list', 'devices', 'available', '-j')).devices;
    const available = Object.keys(devices).filter(key => key.includes('.iOS-')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .flatMap(key => devices[key] as Device[]).filter(device => device.isAvailable !== false && !device.isDeleted);
    const candidates = available.filter(device => device.name.toLowerCase() === name.toLowerCase());
    const device = candidates[0] ?? (!explicit && /^i(phone|pad)$/i.test(name) && available.filter(device => device.name.toLowerCase().startsWith(name.toLowerCase())).length === 1
      ? available.find(device => device.name.toLowerCase().startsWith(name.toLowerCase())) : undefined);
    if (!device) return { installed: 'unknown' as const };
    const containers = join(device.dataPath, 'Containers/Bundle/Application');
    const folders = await readdir(containers).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const folder of folders) {
      const root = join(containers, folder);
      for (const entry of (await readdir(root)).filter(entry => entry.endsWith('.app'))) {
        const app = join(root, entry);
        const { stdout } = await exec('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, 'Info.plist')], { timeout: 3000 });
        const info = JSON.parse(stdout);
        if (info.CFBundleIdentifier !== bundle) continue;
        const files = await readdir(app);
        const embedded = files.some(file => /\.(?:jsbundle|hbc)$/.test(file));
        const schemes: string[] = (info.CFBundleURLTypes ?? []).flatMap((type: { CFBundleURLSchemes?: string[] }) => type.CFBundleURLSchemes ?? []);
        const scheme = schemes.find(value => /^exp\+[\w.-]+$/.test(value))
          ?? (files.includes('EXDevLauncher.bundle') ? schemes.find(value => /^[a-z][\w+.-]*$/i.test(value)) : undefined);
        const executable = info.CFBundleExecutable;
        const appFile = (name: string) => files.includes(name) ? stat(join(app, name)).catch(() => undefined) : undefined;
        const [binary, debug] = typeof executable === 'string' && /^[^/]+$/.test(executable)
          ? await Promise.all([appFile(executable), appFile(executable + '.debug.dylib')]) : [];
        // Xcode can update the debug library while leaving the executable stub alone.
        const dates = [binary, debug].flatMap(file => file?.isFile() && file.mtimeMs <= Date.now() ? [file.mtimeMs] : []);
        const builtAt = dates.length ? Math.max(...dates) : undefined;
        const debugIdentity = debug ? `:${debug.ino}:${debug.ctimeMs}` : '';
        const identity = await stat(app).then(info => `${app}:${info.ino}:${info.ctimeMs}:${binary?.ino}:${binary?.ctimeMs}${debugIdentity}`, () => undefined);
        return { installed: embedded || !scheme ? 'release' as const : 'development' as const, scheme, device, bundle, identity, ...(builtAt === undefined ? {} : { builtAt }) };
      }
    }
    return { installed: 'missing' as const };
  } catch { return { installed: 'unknown' as const }; }
}

export async function openTaskBundle(device: { udid: string; state: string }, scheme: string, port: number, signal: AbortSignal, opening: () => void) {
  if (device.state !== 'Booted') {
    await simctl('boot', device.udid);
    await exec('/usr/bin/xcrun', ['simctl', 'bootstatus', device.udid, '-b'], { timeout: 120000, signal });
  }
  signal.throwIfAborted();
  opening();
  await exec('/usr/bin/xcrun', ['simctl', 'openurl', device.udid, scheme + '://expo-development-client/?url=' + encodeURIComponent('http://127.0.0.1:' + port)], { timeout: 5000, signal });
}

export function bundleServed(line: string, launched: boolean) {
  return launched && /^iOS Bundled\s+\d+ms\s+.+\(\d+ modules?\)\s*$/.test(stripVTControlCharacters(line).trim());
}

export const bundleWaitMs = 180_000;

export async function confirmTaskBundle(target: { device: { udid: string; state: string }; scheme: string; port: number }, session: AbortSignal,
  opening: () => void, output: () => string, services = { fetch, open: openTaskBundle, delay }) {
  const startup = AbortSignal.any([session, AbortSignal.timeout(bundleWaitMs)]);
  const status = 'http://127.0.0.1:' + target.port + '/status';
  while (true) {
    startup.throwIfAborted();
    const ready = await services.fetch(status, { signal: AbortSignal.any([startup, AbortSignal.timeout(1000)]) })
      .then(async response => response.ok && (await response.text()).trim() === 'packager-status:running')
      .catch(() => false);
    if (ready) break;
    await services.delay(250, undefined, { signal: startup });
  }
  await services.open(target.device, target.scheme, target.port, session, opening);
  const signal = AbortSignal.any([session, AbortSignal.timeout(bundleWaitMs)]);
  // Metro reports a completed iOS bundle request on this session's port.
  while (true) {
    session.throwIfAborted();
    const log = output();
    if (missingNativeModule(log)) throw new Error('Cannot find native module');
    if (log.split(/[\r\n]/).slice(0, -1).some(line => bundleServed(line, true))) return new Date().toISOString();
    await services.delay(250, undefined, { signal });
  }
}

// Screen proof must give the simulator back before Try it opens another bundle.
let proof: { controller: AbortController; done: Promise<void> } | undefined;
let tryStarts = 0;
export const simulatorInUse = 'Try it is using a simulator. Stop Try it before taking simulator screenshots.';

export function reserveSimulatorTry() {
  tryStarts++;
  proof?.controller.abort(new Error(simulatorInUse));
  return { ready: proof?.done, release: () => { tryStarts--; } };
}

export async function withSimulatorProof<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) {
  if (tryStarts) throw new Error(simulatorInUse);
  if (proof) throw new Error('Another screen proof run is using a simulator.');
  const controller = new AbortController();
  const done = Promise.withResolvers<void>();
  proof = { controller, done: done.promise };
  try { return await run(AbortSignal.any([signal, controller.signal])); }
  finally { proof = undefined; done.resolve(); }
}
