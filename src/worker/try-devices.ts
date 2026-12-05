import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { shellQuote } from '../core/files.ts';
import { ForemanError, type Task } from '../core/index.ts';
import { subscriptionEnvironment } from './runner.ts';

type DeviceResults = NonNullable<NonNullable<Task['trying']>['devices']>;
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(id);
const reconnect = (name: string) => `${name} is not reachable. Reconnect it and try again.`;
const trust = (name: string) => `${name} does not trust this Mac. Unlock it, tap Trust, then try again.`;

function runRead(file: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(file, args, { timeout: 10_000, env: subscriptionEnvironment() }, error => error ? reject(error) : resolve());
    child.stdin?.end();
  });
}

function deviceWords(reachable: boolean, paired: boolean, locked: unknown) {
  if (!paired) return 'not trusted';
  if (!reachable) return 'not reachable';
  return locked === true ? 'locked' : locked === false ? 'ready' : 'could not check';
}

export class TryDevices {
  readonly xcrun: string;
  #run: typeof runRead;
  #cached?: { time: number; list: Promise<DeviceTarget[]> };
  #names = new Map<string, string>();

  constructor(xcrun = '/usr/bin/xcrun', run = runRead) { this.xcrun = xcrun; this.#run = run; }

  private async detect(): Promise<DeviceTarget[]> {
    const dir = await mkdtemp(join(tmpdir(), 'foreman-devices-'));
    const read = async (name: string, args: string[]) => {
      const path = join(dir, name);
      await this.#run(this.xcrun, ['devicectl', ...args, '--json-output', path]);
      return JSON.parse(await readFile(path, 'utf8')).result;
    };
    try {
      const { devices } = await read('list.json', ['list', 'devices']);
      if (!Array.isArray(devices)) throw new Error('Missing device list');
      const targets = await Promise.all(devices.map(async (item: any): Promise<DeviceTarget | undefined> => {
        const hardware = item.properties?.hardware ?? item.hardwareProperties;
        const conn = item.properties?.connection ?? item.connectionProperties;
        const id = hardware?.udid, tunnel = conn?.state ?? conn?.tunnelState;
        if (!validId(id) || hardware.reality !== 'physical' || tunnel === 'unavailable') return;
        const name = item.properties?.state?.name || item.deviceProperties?.name || hardware.marketingName || 'Unnamed device';
        // An idle paired device can advertise an on-demand tunnel over cable or Wi-Fi.
        const reachable = ['connected', 'connecting', 'available'].includes(conn?.connectionState ?? tunnel) ||
          item.capabilities?.some((c: { featureIdentifier?: string }) => c.featureIdentifier === 'com.apple.coredevice.feature.connectdevice') === true;
        const paired = (conn?.pairingState ?? item.connectionProperties?.pairingState) === 'paired';
        const lock = reachable && paired ? await read(id + '.json', ['device', 'info', 'lockState', '--device', id]).catch(() => undefined) : undefined;
        const status = deviceWords(reachable, paired, lock?.passcodeRequired);
        this.#names.set(id, name);
        return { device: true, id, name, model: hardware.marketingName || hardware.productType || '', status, pickable: reachable && paired };
      }));
      return targets.filter((d): d is DeviceTarget => Boolean(d));
    } catch { throw new ForemanError('Foreman could not list connected devices. Check that Xcode can see them and try again.', 409); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }

  list(fresh = false) {
    if (fresh || !this.#cached || Date.now() - this.#cached.time >= 5000) this.#cached = { time: Date.now(), list: this.detect() };
    return this.#cached.list;
  }

  async select(ids: unknown, fresh = true): Promise<DeviceResults> {
    if (!Array.isArray(ids) || !ids.length || !ids.every(validId)) throw new ForemanError('Pick at least one connected device.');
    const targets = await this.list(fresh);
    const results: DeviceResults = [...new Set(ids)].map(id => {
      const target = targets.find(device => device.id === id);
      const name = target?.name ?? this.#names.get(id) ?? 'The selected device';
      return target?.pickable ? { id, name, status: 'waiting' } :
        { id, name, status: 'failed', message: target?.status === 'not trusted' ? trust(name) : reconnect(name) };
    });
    if (fresh && results.every(d => d.status === 'failed')) throw new ForemanError(results.map(d => d.message).join(' '), 409);
    return results;
  }
}

interface DeviceTarget { device: true; id: string; name: string; model: string; status: string; pickable: boolean }

export function deviceScript(template: string, devices: DeviceResults, xcrun: string) {
  const [first, ...others] = devices.filter(d => d.status === 'waiting').map(d => d.id);
  if (![first, ...others].every(validId)) throw new Error('Pick a connected device.');
  // The template can fail during install or launch after it has compiled a usable app.
  // Use the C locale so awk can scan malformed bytes. Keep the pipe open if awk fails anyway.
  const build = `(
${template.replaceAll('{device}', first)}
)`;
  return `exec 2>&1
mark() { printf '\\nFOREMAN_DEVICE %s %s %s\\n' "$1" "$2" "$3"; }
stamp=$(mktemp "$FOREMAN_BUILD_DIR/.device-build.XXXXXX") || exit 1
trap 'rm -f "$stamp" "$stamp.exit" "$stamp.built" "$stamp.app"' EXIT
mark ${first} start
${others.length ? `(
${build}
echo "$?" > "$stamp.exit"
) | (
LC_ALL=C awk -v built="$stamp.built" -v appfile="$stamp.app" '{
  print; fflush()
  install = $0
  gsub(sprintf("%c", 27) "[[][0-?]*[ -/]*[@-~]", "", install)
  if (match(install, /(^|[[:blank:]])Installing[[:blank:]]+\\/.*\\.app[[:space:]]*$/)) {
    install = substr(install, RSTART, RLENGTH)
    sub(/^[[:blank:]]*Installing[[:blank:]]+/, "", install)
    sub(/[[:space:]]+$/, "", install)
    print install > appfile; close(appfile)
  }
  line = tolower($0)
  if (line ~ /build succeeded|failed to (install|launch) the app|device (is |was )?(locked|disconnected|not trusted|not reachable)/) {
    print "yes" > built; close(built)
  }
}'
filter=$?
if [ "$filter" != 0 ]; then
  cat
  printf '\\nForeman could not scan the build output (filter exited with code %s).\\n' "$filter"
fi
exit "$filter"
)
filter=$?
built=$(cat "$stamp.exit")` : `${build}
built=$?`}
mark ${first} end "$built"
failed=${devices.some(d => d.status === 'failed') ? 1 : 0}
[ "$built" = 0 ] || failed=1
${others.length ? `app=''
reported=''
if [ -f "$stamp.app" ]; then IFS= read -r reported < "$stamp.app"; fi
if [ -d "$reported" ]; then
  app=$reported
else
  newest=$stamp
  for candidate in "$FOREMAN_BUILD_DIR"/Build/Products/*-iphoneos/*.app ios/build/Build/Products/*-iphoneos/*.app; do
    [ -d "$candidate" ] || continue
    if [ -n "$(find "$candidate" -prune -newer "$newest" -print)" ]; then app=$candidate; newest=$candidate; fi
  done
fi
bundle=''
if [ -n "$app" ]; then bundle=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist"); fi
for id in ${others.join(' ')}; do
  mark "$id" start
  if [ "$built" != 0 ] && [ ! -f "$stamp.built" ]; then
    if [ "$filter" != 0 ]; then echo FOREMAN_BUILD_FILTER_FAILED; else echo FOREMAN_BUILD_FAILED; fi
    code=1
  elif [ -z "$app" ] || [ -z "$bundle" ]; then
    echo FOREMAN_APP_MISSING
    printf 'App path reported by the build: %s\\n' "\${reported:-none}"
    printf 'Fallback locations: %s/Build/Products/*-iphoneos/*.app and ios/build/Build/Products/*-iphoneos/*.app\\n' "$FOREMAN_BUILD_DIR"
    code=1
  else
    ${shellQuote(xcrun)} devicectl device install app --device "$id" "$app" &&
      echo 'Launching' &&
      ${shellQuote(xcrun)} devicectl device process launch --device "$id" "$bundle"
    code=$?
  fi
  mark "$id" end "$code"
  [ "$code" = 0 ] || failed=1
done` : ''}
exit "$failed"`;
}

export const deviceBuildFailure = (name: string) => `${name} was not attempted because the build failed.`;

export function buildFailureLine(output: string) {
  const lines = stripVTControlCharacters(output).split(/[\r\n]/).map(line => line.trim());
  const failure = lines.find(line => /^\*\* BUILD FAILED \*\*$|Failed to build iOS project|\bxcodebuild\b.*exited with error code/i.test(line));
  if (failure) return lines.find(line => /\berror:/i.test(line)) || failure;
}

function failure(name: string, output: string, built: boolean) {
  if (output.includes('FOREMAN_BUILD_FILTER_FAILED')) return `Foreman could not confirm the build was ready to install on ${name} because the output filter failed. Open Watch the build for details.`;
  if (output.includes('FOREMAN_APP_MISSING')) return `Foreman could not find the built app to install on ${name}. It looked for the path reported by the build and checked Foreman’s build folder and ios/build. Open Watch the build for the search paths.`;
  if (!built && (output.includes('FOREMAN_BUILD_FAILED') || buildFailureLine(output))) return deviceBuildFailure(name);
  if (/not trusted|untrusted|trust this|not paired|pairing.*(denied|required)/i.test(output)) return trust(name);
  if (/\blocked\b|DeviceLocked|passcodeRequired.*true/i.test(output)) return `Unlock ${name} and try again.`;
  if (/disconnect|not connected|not reachable|device.*(unavailable|not found)|no device.*found/i.test(output)) return `${name} disconnected during the install. Reconnect it and try again.`;
  return `Installing on ${name} failed. Open Watch the build for details.`;
}

export function deviceProgress(devices: DeviceResults, step?: (text: string) => void) {
  let partial = '', recent = '';
  let built = false;
  let active: DeviceResults[number] | undefined;
  const first = devices.find(d => d.status === 'waiting');
  return (chunk: string) => {
    const lines = (partial + chunk).split(/[\r\n]/);
    partial = lines.pop()!.slice(-8192);
    for (const raw of lines) {
      const line = stripVTControlCharacters(raw);
      const marker = /^FOREMAN_DEVICE ([\w-]+) (start|end)\s*(\d*)$/.exec(line);
      if (!marker) {
        recent = (recent + '\n' + line).slice(-8192);
        if (active && /\*\* BUILD SUCCEEDED \*\*|\bInstalling\s+\S.*\.app\s*$|devicectl device install app/i.test(line)) built = true;
        if (active && /\*\* BUILD SUCCEEDED \*\*|\binstalling(?:\s|…|\.|$)|devicectl device install app/i.test(line)) {
          active.status = 'installing'; step?.('Installing on ' + active.name);
        }
        if (active && /\blaunching\b|devicectl device process launch/i.test(line)) {
          active.status = 'installing'; step?.('Launching');
        }
        continue;
      }
      const device = devices.find(d => d.id === marker[1]);
      if (!device) continue;
      if (marker[2] === 'start') {
        active = device; recent = ''; built = false;
        if (device !== first) { device.status = 'installing'; step?.('Installing on ' + device.name); }
      }
      else if (marker[3] === '0') device.status = 'installed';
      else {
        device.status = 'failed';
        device.message = first && device !== first && first.status === 'failed' && first.message === deviceBuildFailure(first.name)
          ? deviceBuildFailure(device.name) : failure(device.name, recent, built);
      }
      if (marker[2] === 'end') active = undefined;
    }
  };
}

export function finishDevices(devices: DeviceResults | undefined, reason: string) {
  for (const d of devices ?? []) if (d.status === 'waiting' || d.status === 'installing') {
    d.status = 'failed';
    d.message = `Foreman could not confirm installation on ${d.name}. ${reason}`;
  }
}
